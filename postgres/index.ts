import type { Retrieval } from '../platform/retrieval.ts'
import type { Directory } from '../identity/index.ts'
import { createHash, randomUUID } from 'node:crypto'
import type { Answer, AnswerControl, MaterialVersion, SaveDraft, PublicationIntent, Conversation, Employee, Question, Source, Thread } from '../contracts.ts'
import { Proposals, type Passage } from '../knowledge/propose.ts'
import { missing, principal, Problem, resourceId, type Actor } from '../platform/validation.ts'
import { details, greeting, modelRef, type Profile } from '../platform/models.ts'
import { sourceView, type SourceRow } from '../platform/documents.ts'
import { changed, Database, owned, type Session } from './database.ts'
import { abandon, commit, context, library, save, trial, type Authority } from './publication.ts'
import type {DraftAccess} from './drafts.ts'
import { consultationAccessVersion, execute, history, reconcile, scheduleBinding, teamFirstTurn } from './turns.ts'

// 内容版本只判断编辑冲突。知识发布也会更新 stamp，生成与发布仍使用原有代次。
function versioned(actor: Actor, employee: Profile & { id: string }) {
  const { id, name, instructions, modelId, welcome, starters } = employee
  const profileVersion = [[name, instructions, modelId ?? null], welcome ?? '', starters ?? []]
    .map((value, group) => createHash('sha256')
      .update(JSON.stringify(['profile-v1', actor.tenantId, actor.userId, id, group, value])).digest('hex'))
    .join('.')
  return { ...employee, profileVersion }
}

function member(owner: Actor, target: Actor) {
  const { tenantId, userId } = principal(target)
  if (tenantId !== owner.tenantId) missing()
  if (owner.userId === userId) throw new Problem(400, 'INVALID_MEMBER', '不能邀请自己。')
  return userId
}

type SharingAuthority = ReturnType<Directory['sharingAuthority']>
type Review = { listingId: string; requestId: string }

async function lockSharing(db: Session, employee: string, auth: SharingAuthority, review?: Review) {
  const signedOut = (): never => { throw new Problem(401, 'LOGIN_REQUIRED', '请重新登录。') }
  // 先锁上架行再锁申请，与下架的级联删除同序。其后任何失败都回滚到 review。
  if (review) {
    const listing = await db.query(`SELECT FROM sispace_state.plaza
      WHERE tenant=org() AND owner=actor() AND employeeId=$1 AND id=$2 FOR SHARE`, [employee, review.listingId])
    if (!listing.rowCount) missing()
    const claim = await db.query(`SELECT FROM sispace_state.plaza_requests
      WHERE id=$1 AND listingId=$2 AND applicant=$3 AND state='review' FOR UPDATE`,
      [review.requestId, review.listingId, auth.target])
    if (!claim.rowCount) missing()
  }
  // 账号换代触发删除会话，必须先按稳定顺序锁账号，最后锁原会话。
  const accounts = await db.query(`SELECT a.userId, a.version, a.enabled=1 AS enabled FROM sispace_state.accounts a
    JOIN sispace_state.realm d ON d.id=1
    WHERE a.tenantId=$1 AND a.userId IN (actor(),$2)
      AND encode(sha256(convert_to(d.namespace || '/' || a.tenantId,'UTF8')),'hex')=org()
    ORDER BY a.userId FOR SHARE OF a`, [auth.organization, auth.target])
  const current = (user: string, version: number) => accounts.rows.some(row =>
    row.userid === user && row.enabled === true && Number(row.version) === version)
  if (!current(auth.owner, auth.version)) signedOut()
  if (!current(auth.target, auth.targetVersion)) missing()
  const session = (await db.query(`SELECT started,lastSeen FROM sispace_state.sessions
    WHERE keyHash=$1 AND tenantId=$2 AND userId=actor() AND version=$3 FOR SHARE`,
    [auth.sessionHash, auth.organization, auth.version])).rows[0]
  return () => {
    const now = auth.now()
    if (!session || Number(session.started) + auth.lifetime <= now ||
        Number(session.lastseen) + auth.maxIdle <= now) signedOut()
  }
}

// 仅由服务端传入。actor 使用映射后的工作区租户，organization 来自受信目录配置。
export type ReplyAuthorization = Readonly<{
  organization: string
  accountVersion: number
  room: string
  requestId: string
  worker: string
  deadline: number
  employeeId: string
  conversationId: string
  answerId: string
  workspaceRevision: string
  selection?: Readonly<{ version: number; principal: string }>
}>

export class PgWorkspace {
  #db: Database
  #answer: Answer
  #shutdown = new AbortController()
  #pending = new Set<Promise<unknown>>()
  #proposals: Proposals

  #retrieval?: Retrieval
  #draftAccess?: DraftAccess

  constructor(connectionString: string, answer: Answer, draftAccess?:DraftAccess, retrieval?:Retrieval) {
    this.#retrieval=retrieval
    this.#draftAccess=draftAccess
    this.#db = new Database(connectionString)
    this.#answer = answer
    this.#proposals = new Proposals(answer)
  }

  async close() {
    if (this.#shutdown.signal.aborted) return
    this.#shutdown.abort()
    this.#proposals.close()
    await Promise.allSettled(this.#pending)
    await this.#db.close()
  }

  revision(actor: Actor): Promise<string> {
    return this.#db.run(actor, 'read', async db =>
      (await db.query('SELECT revision FROM revisions')).rows[0]?.revision ?? '0')
  }

  // 只为新建的临时工作区准备样例。并发初始化在同一租户写锁下复核，失败整批回滚。
  seed(actor: Actor, examples: (Profile & {knowledge: Pick<Source, 'title' | 'content'>[]})[]) {
    return this.#db.run(actor, 'publication', async db => {
      if ((await db.query('SELECT FROM employees WHERE owner_id=actor() LIMIT 1')).rowCount) return
      for (const profile of examples) {
        const employee = await this.#createEmployee(db, profile)
        for (const source of profile.knowledge) {
          const c=await context(db,employee.id)
          const base=await save(c,{kind:'manual',title:source.title,content:source.content,classification:'ordinary'})
          const {token}=await trial(c,base,source.title)
          await commit(c,{...base,action:'publish',key:randomUUID(),token,confirmed:true,expanded:true})
        }
      }
    })
  }

  employees(actor: Actor): Promise<Employee[]> {
    return this.#db.run(actor, 'read', async db => {
      const result = await db.query(`SELECT id,name,welcome,starters,instructions,model_id,
        CASE WHEN e.owner_id<>actor() THEN binding(e.id) END AS member_grant FROM employees e
        LEFT JOIN guides g ON g.employee=e.id ORDER BY serial_no`)
      return result.rows.map(({ id, name, welcome, starters, instructions, model_id, member_grant }): Employee => {
        const visible = { id, name, ...greeting(welcome, starters) }
        return instructions === null ? { ...visible, instructions: '', access: 'member',
          ...(member_grant && { accessVersion: consultationAccessVersion(actor, id, member_grant) }) }
          : versioned(actor, { ...visible, instructions, ...modelRef(model_id ?? undefined) })
      })
    })
  }

  createEmployee(actor: Actor, input: Profile): Promise<Employee> {
    return this.#db.run(actor, 'write', async db => {
      return versioned(actor, await this.#createEmployee(db, input))
    })
  }

  async #createEmployee(db: Session, input: Profile) {
    const { welcome, starters, ...profile } = details(input)
    const id = randomUUID()
    await db.query(`INSERT INTO employees(tenant,id,owner_id,name,welcome,starters)
      VALUES(org(),$1,actor(),$2,$3,$4)`, [id,profile.name,welcome ?? '',starters ?? []])
    await db.query(`INSERT INTO guides(tenant,employee,owner_id,instructions,model_id)
      VALUES(org(),$1,actor(),$2,$3)`, [id,profile.instructions,profile.modelId ?? null])
    await changed(db)
    return { id, ...profile, ...greeting(welcome, starters) }
  }

  updateEmployee(actor: Actor, id: string, input: Profile, profileVersion: string | undefined): Promise<Employee> {
    return this.#db.run(actor, 'write', async db => {
      await owned(db, id)
      const { name, instructions, modelId, welcome, starters } = details(input)
      if (!profileVersion || !/^[a-f0-9]{64}(?:\.[a-f0-9]{64}){2}$/.test(profileVersion)) {
        throw new Problem(400, 'PROFILE_VERSION_REQUIRED', '请重新打开员工资料后再编辑。')
      }
      const row = (await db.query(`SELECT name,instructions,model_id,welcome,starters
        FROM employees JOIN guides ON employee=id WHERE id=$1 AND employees.owner_id=actor()`, [id])).rows[0]
      if (!row) missing()
      const current = versioned(actor, { id, name: row.name, instructions: row.instructions,
        modelId: row.model_id, welcome: row.welcome, starters: row.starters }).profileVersion.split('.')
      const base = profileVersion.split('.')
      if (base[0] !== current[0] || (welcome !== undefined && base[1] !== current[1]) ||
          (starters !== undefined && base[2] !== current[2])) {
        throw new Problem(409, 'PROFILE_CHANGED', '员工资料已更新，请核对最新版后再保存。')
      }
      const visible = await db.query(`UPDATE employees SET name=$2,
        welcome=coalesce($3,welcome), starters=coalesce($4,starters)
        WHERE id=$1 RETURNING welcome,starters`, [id,name,welcome,starters])
      const result = await db.query(`UPDATE guides SET instructions=$2,model_id=coalesce($3,model_id)
        WHERE employee=$1 RETURNING model_id`, [id,instructions,modelId ?? null])
      if (!result.rowCount) missing()
      await changed(db, id)
      return versioned(actor, { id, name, instructions, ...modelRef(result.rows[0].model_id ?? undefined),
        ...greeting(visible.rows[0].welcome, visible.rows[0].starters) })
    })
  }

  members(actor: Actor, employeeId: string): Promise<string[]> {
    return this.#db.run(actor, 'read', async db => {
      await owned(db, employeeId)
      return (await db.query('SELECT member FROM members WHERE employee=$1 ORDER BY member', [employeeId]))
        .rows.map(row => row.member)
    })
  }

  // 无目录的合成初始化与内部测试。HTTP 与广场必须走 changeSharing。
  async shareEmployee(actor: Actor, employeeId: string, target: Actor) {
    return this.#membership(actor, employeeId, target, true)
  }

  async unshareEmployee(actor: Actor, employeeId: string, target: Actor) {
    return this.#membership(actor, employeeId, target, false)
  }

  async changeSharing(actor: Actor, employeeId: string, shared: boolean, auth: SharingAuthority, review?: Review) {
    if (auth.owner !== actor.userId || (review && !shared)) missing()
    return this.#membership(actor, employeeId, { tenantId: actor.tenantId, userId: auth.target }, shared, auth, review)
  }

  async #membership(actor: Actor, employeeId: string, target: Actor, shared: boolean,
    auth?: SharingAuthority, review?: Review) {
    const owner = principal(actor)
    const invitee = principal(target)
    return this.#db.run(owner, 'write', async db => {
      await owned(db, employeeId)
      const user = member(owner, invitee)
      const verify = auth && await lockSharing(db, employeeId, auth, review)
      verify?.()
      const grant = shared
        ? await db.query(`INSERT INTO members VALUES(org(),$1,actor(),$2,$3)
            ON CONFLICT DO NOTHING`, [employeeId, user, randomUUID()])
        : await db.query('DELETE FROM members WHERE employee=$1 AND member=$2', [employeeId, user])
      if (!shared && !grant.rowCount) missing()
      if (grant.rowCount) await changed(db)
      if (review) {
        const consumed = await db.query("DELETE FROM sispace_state.plaza_requests WHERE id=$1 AND state='review'",
          [review.requestId])
        if (!consumed.rowCount) missing()
      }
      verify?.()
    })
  }

  verifyOwner(actor: Actor, employeeId: string): Promise<void> {
    return this.#db.run(actor, 'read', db => owned(db, employeeId))
  }

  knowledge(actor: Actor, employeeId: string): Promise<Source[]> {
    return this.#db.run(actor, 'read', async db => {
      await owned(db, employeeId)
      return (await db.query<SourceRow>(`SELECT id,title,content,document_id AS "documentId",graph,previous_graph AS "previousGraph",edition,revised_at AS "revisedAt" FROM knowledge
        WHERE employee=$1 ORDER BY serial_no DESC`, [employeeId])).rows.map(sourceView)
    })
  }

  #maintain<T>(actor:Actor, employee:string, account:Authority|undefined,
    run:(c:Awaited<ReturnType<typeof context>>)=>Promise<T>) {
    return this.#db.run(actor,'publication',async db=>{
      const c=await context(db,employee,account)
      const result=await run(c)
      account?.verify()
      return result
    })
  }

  library(actor:Actor,employee:string,account?:Authority) {
    return this.#maintain(actor,employee,account,library)
  }

  saveDraft(actor:Actor,employee:string,input:SaveDraft,account?:Authority) {
    return this.#maintain(actor,employee,account,c=>save(c,input))
  }

  discardDraft(actor:Actor,employee:string,base:MaterialVersion,account?:Authority) {
    return this.#maintain(actor,employee,account,c=>abandon(c,base))
  }

  trial(actor:Actor,employee:string,base:MaterialVersion,question:string,account?:Authority) {
    return this.#maintain(actor,employee,account,c=>trial(c,base,question))
  }

  publication(actor:Actor,employee:string,input:PublicationIntent,lookup:boolean,account?:Authority) {
    return this.#maintain(actor,employee,account,c=>commit(c,input,lookup))
  }

  async proposeGraph(actor: Actor, employeeId: string, id: string, mode: 'offline' | 'dsh',
    input: Record<string, unknown>, authorized: () => boolean, signal: AbortSignal) {
    const user = principal(actor)
    // 仅读取负责人在当前员工下选中的一段；不使用成员咨询权限，不跨模型调用持锁。
    const read = () => this.#db.run(user,'read',async db => (await db.query<Passage>(
      `SELECT k.content, g.model_id AS "modelId", e.stamp FROM knowledge k
        JOIN employees e ON e.tenant=k.tenant AND e.id=k.employee
        JOIN guides g ON g.tenant=e.tenant AND g.employee=e.id
        WHERE e.owner_id=actor() AND e.id=$1 AND k.id=$2`, [resourceId(employeeId),resourceId(id)])).rows[0])
    const reserve = (request: string, stamp: Passage['stamp'], binding: string | null) =>
      this.#db.run(user,'proposal',async db => {
        const digest = createHash('sha256').update(JSON.stringify([employeeId,id,stamp,binding])).digest('hex')
        const inserted = await db.query(`INSERT INTO sispace_state.proposal_requests
          (tenant,actor,request_id,digest,created) VALUES (org(),actor(),$1,$2,clock_timestamp())
          ON CONFLICT DO NOTHING`,[request,digest])
        return inserted.rowCount === 1
      })
    const task = this.#proposals.run(user,mode,input,read,authorized,signal,reserve)
    this.#pending.add(task)
    try { return await task }
    finally { this.#pending.delete(task) }
  }

  conversations(actor: Actor): Promise<Conversation[]> {
    return this.#db.run(actor, 'read', async db =>
      (await db.query(`SELECT id,employee AS "employeeId",title,updated AS "updatedAt" FROM chats c
        ORDER BY (SELECT max(serial_no) FROM turns WHERE chat=c.id) DESC`)).rows)
  }

  history(actor: Actor, id: string) {
    return this.#db.run(actor, 'history', db => history(db, id, actor, this.#draftAccess))
  }

  async authorizeReply(actor: Actor, claim: ReplyAuthorization): Promise<boolean> {
    try {
      const {tenantId,userId} = principal(actor)
      const {organization,accountVersion,room,requestId,worker,deadline,
        employeeId,conversationId,answerId,workspaceRevision} = claim
      if (!Number.isSafeInteger(accountVersion) || accountVersion <= 0 || !Number.isSafeInteger(deadline)) return false
      // 收件账本的主体键固定到咨询者和员工。
      const owner = createHash('sha256').update(JSON.stringify([userId,employeeId])).digest('hex')
      return await this.#db.run({tenantId,userId}, 'history', async db => {
        await db.query("SET LOCAL lock_timeout='1500ms'; SET LOCAL statement_timeout='2s'")
        // Database.run 已取得租户共享锁。对同一主体的轮次提交使用现有的锁键。
        await db.query('SELECT pg_advisory_xact_lock_shared(hashtext($1),hashtext($2))', [tenantId,userId])
        const account = await db.query(`SELECT FROM sispace_state.accounts
          WHERE tenantId=$1 AND userId=$2 FOR SHARE`, [organization,userId])
        if (!account.rowCount) return false
        const selection = claim.selection
        if (selection) {
          const locked = await db.query('SELECT FROM sispace_state.private_rooms WHERE room=$1 FOR UPDATE',[room])
          if (!locked.rowCount) return false
        }
        const entry = await db.query('SELECT FROM sispace_state.inbox WHERE id=$1 FOR SHARE', [requestId])
        if (!entry.rowCount) return false

        // 取锁语句只定位行。许可只取下面这条 READ COMMITTED 语句的快照。
        const {rows} = await db.query<{ allowed: boolean }>(`SELECT EXISTS (
          SELECT FROM sispace_state.accounts a
          JOIN sispace_state.realm d ON d.id=1
          JOIN sispace_state.inbox i ON i.id=$3
          JOIN revisions v ON v.tenant=org()
          JOIN requests r ON r.tenant=v.tenant AND r.uid=actor() AND r.request_id=i.id
          JOIN chats c ON c.tenant=r.tenant AND c.uid=r.uid AND c.id=r.chat AND c.employee=r.employee
          JOIN answers b ON b.tenant=c.tenant AND b.uid=c.uid AND b.chat=c.id AND b.id=r.token::text
          WHERE a.tenantId=$1 AND a.userId=actor() AND a.enabled=1 AND a.version=$2
            AND encode(sha256(convert_to(d.namespace || '/' || a.tenantId,'UTF8')),'hex')=org()
            AND i.room=$4 AND i.owner=$5 AND i.worker=$6 AND i.deadline=$7
            AND CASE WHEN $12::integer IS NULL THEN NOT EXISTS (
              SELECT FROM sispace_state.private_rooms WHERE room=i.room)
            ELSE EXISTS (
              SELECT FROM sispace_state.private_rooms p JOIN sispace_state.private_events e ON e.room=p.room
              WHERE p.room=i.room AND e.id=i.id AND e.action='ask' AND e.digest=i.digest AND p.version=$12 AND e.version=p.version
                AND p.principal=$13 AND e.principal=p.principal AND p.employee=$8 AND e.employee=p.employee
                AND p.revision=$11) END
            AND i.state='pending' AND i.receipt IS NULL
            AND i.deadline > extract(epoch FROM statement_timestamp()) * 1000
            AND i.rowid=(SELECT rowid FROM sispace_state.inbox WHERE room=i.room ORDER BY rowid DESC LIMIT 1)
            AND r.state='completed' AND r.employee=$8 AND c.id=$9 AND i.thread=c.id
            AND v.revision::text=$11 AND b.id || '-a'=$10
            AND b.id=(SELECT t.id FROM turns t WHERE t.tenant=c.tenant AND t.uid=c.uid
              AND t.chat=c.id ORDER BY t.serial_no DESC LIMIT 1)
        ) AS allowed`, [organization,accountVersion,requestId,room,owner,worker,deadline,
          employeeId,conversationId,answerId,workspaceRevision,selection?.version ?? null,selection?.principal ?? null])
        if (!rows[0]?.allowed) return false
        if (!selection) return true
        const reserved = await db.query(`INSERT INTO sispace_state.private_dispatches(id,room)
          VALUES($1,$2) ON CONFLICT DO NOTHING`,[requestId,room])
        return reserved.rowCount === 1
      })
    } catch {
      // 未知状态交原键人工核对。这里不读取或改写回执。
      return false
    }
  }

  scheduleBinding(actor: Actor, employeeId: string) {
    return this.#db.run(actor, 'turn', db => scheduleBinding(db, this.#answer, actor, resourceId(employeeId)))
  }

  teamFirstTurn(actor: Actor, runId: string, position: number, employeeId: string, binding: string) {
    const user = principal(actor)
    return this.#db.run(user, 'history', db => teamFirstTurn(db, user, runId, position, employeeId, binding))
  }

  async reconcile(actor: Actor, question: Question) {
    const user = principal(actor)
    return this.#db.run(user, 'history', db => reconcile(db, user, question, this.#draftAccess))
  }

  async turn(actor: Actor, question: Question, stillAuthorized?: () => boolean, control?: AnswerControl, binding?: string) {
    const task = execute(this.#db, this.#answer, this.#shutdown.signal, actor, question, stillAuthorized, control, binding, this.#draftAccess, this.#retrieval)
    this.#pending.add(task)
    try { return await task }
    finally { this.#pending.delete(task) }
  }
}
