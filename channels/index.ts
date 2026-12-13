import { createHash, randomUUID } from 'node:crypto'
import type { PostgresState } from '../postgres/state.ts'
import type { Actor } from '../platform/validation.ts'
import type { Question, Thread } from '../contracts.ts'
import type { PgWorkspace } from '../postgres/index.ts'

export type InboxWorkspace = Pick<PgWorkspace,'revision' | 'employees' | 'history' | 'turn'>

type Route = Readonly<{
  tenantId: string
  channel: string
  accountId: string
  employeeId: string
  senderId: string
  chatId: string
}>
export type Incoming = Route & {
  kind: 'private'
  messageId: string
  text: string
  // 仅验签器可根据可信交互事件设置，不能从消息正文推断。
  freshSession?: boolean
}
export type Reply = Route & Readonly<{ inReplyTo: string; requestId: string; text: string }>
export type Ports = {
  verify: (raw: unknown) => Incoming | null
  resolveHR: (route: Route) => (Actor & { role: 'hr' }) | null
  reply: (message: Reply, current: () => boolean) => Promise<{ status: 'sent'; receipt: string } | { status: 'unknown' }>
}
type RelayAuthority = {
  organization: string
  enabledVersion: (userId: string) => number | null
  authorizeReply: PgWorkspace['authorizeReply']
  current: () => boolean
}
export type SelectionEvent = Route & {
  kind:'private'; messageId:string; expectedVersion:number; binding:string; accountVersion:number
  action:'select' | 'pause' | 'ask'; text?:string
}
type Duty = {organization:string; userId:string; version:number; grant:string}
export type HandoffEvent = Omit<SelectionEvent,'action'|'text'> & (
  | {action:'request'|'cancel'|'resume'|'status'; duty?:never}
  | {action:'claim'|'return'; duty:Duty}
)
type Responsibility = 'waiting'|'claimed'|'paused'|'automatic'
type HandoffResult = 'denied'|'review'|'stale'|'duplicate'|'waiting-review'|'cancelled'|'returned'|'resumed'|
  'waiting'|'claimed'|{state:Responsibility;version:number;review:boolean}
type Target = Omit<Reply,'text'>
type Proof = {status:'sent'; target:Target; receipt:string} | {status:'unknown'}
export type SelectionPorts = Pick<Ports,'resolveHR'> & {
  mode:'synthetic'
  authority:RelayAuthority
  // 只允许同步的本地授权快照。授权撤销、离岗和重新排班均须轮换 grant。
  verifyHandoff?:(raw:unknown) => HandoffEvent | null
  dutyRoster?:(room:string) => readonly Duty[]
  verifySelection:(raw:unknown) => SelectionEvent | null
  bound:(route:Route,binding:string) => boolean
  dispatch:(message:Reply,current:()=>boolean) => Promise<Proof>
  lookup:(target:Target) => Promise<Proof>
}
type SelectionStatus = Status | 'stale' | 'selected' | 'paused' | 'paused-review'
function matches(target:Target, proof:Proof): proof is Extract<Proof,{status:'sent'}> {
  return proof.status === 'sent' && valid(proof.receipt,512) &&
    (Object.keys(target) as (keyof Target)[]).every(key => proof.target[key] === target[key])
}

type InboxPorts = SelectionPorts | Ports & ({ mode: 'relay'; authority: RelayAuthority } | { mode?: never; authority?: never })
type Status = 'denied' | 'duplicate' | 'busy' | 'sent' | 'review'
type Entry = { owner: string; digest: string; thread: string | null; state: string }

function valid(value: unknown, max = 256): value is string {
  return typeof value === 'string' && value.isWellFormed() && value.length <= max &&
    !!value.trim() && !value.includes('\0')
}

function hash(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

// 验签后重新投影原私聊。运行中的企业中继必须注入联合核验，直接注入仅用于合成端口。
export class PrivateInbox {
  #db: PostgresState
  #workspace: InboxWorkspace
  #ports: InboxPorts
  #closed = false
  #worker = randomUUID()

  constructor(db: PostgresState, workspace: InboxWorkspace, ports: InboxPorts) {
    if (ports.mode && (!ports.authority || typeof ports.authority.authorizeReply !== 'function' ||
        typeof ports.authority.enabledVersion !== 'function' || typeof ports.authority.current !== 'function')) {
      throw Error('私聊中继缺少回传核验能力。')
    }
    this.#workspace = workspace
    this.#ports = ports
    this.#db = db
    this.#expire()
  }

  // 只由受信验签器在认证签名后调用。跨重启、跨实例共用收件账本。
  reserveNonce(nonce: string, signedAtMs: number) {
    const now = Date.now()
    if (this.#closed || !/^[a-f0-9]{32}$/.test(nonce) || !Number.isSafeInteger(signedAtMs) ||
        Math.abs(now - signedAtMs) > 120000) return false
    this.#db.prepare('DELETE FROM relay_nonces WHERE expires<$1').run(now)
    return !!this.#db.prepare('INSERT INTO relay_nonces VALUES($1,$2) ON CONFLICT DO NOTHING')
      .run(nonce, signedAtMs + 120000).changes
  }

  #expire() {
    this.#db.prepare("UPDATE inbox SET state='review' WHERE state='pending' AND deadline<=$1").run(Date.now())
  }

  #identitySafe(route: Route): Actor | null {
    try {
      const hr = this.#ports.resolveHR(route)
      if (hr?.role !== 'hr' || route.tenantId !== hr.tenantId || !valid(hr.userId)) return null
      return { tenantId: hr.tenantId, userId: hr.userId }
    } catch { return null }
  }

  async #accessible(actor: Actor, employeeId: string) {
    return (await this.#workspace.employees(actor)).some(e => e.id === employeeId)
  }

  // 新会话仍沿用原房间的身份约束和去重账本。生成成功前保留旧绑定，失败不能将其清空。
  #claim(room: string, id: string, owner: string, digest: string, fresh: boolean): Status | { thread?: string; deadline: number } {
    const db = this.#db
    return db.write(() => {
      this.#expire()
      const prior = db.prepare('SELECT * FROM inbox WHERE id = $1').get(id) as Entry | undefined
      const last = db.prepare('SELECT * FROM inbox WHERE room = $1 ORDER BY rowid DESC LIMIT 1')
        .get(room) as Entry | undefined
      if (db.prepare('SELECT FROM private_rooms WHERE room=$1').get(room)) {
        if (!prior || prior.owner !== owner || prior.digest !== digest ||
            db.prepare('SELECT FROM private_events WHERE id=$1').get(id)) return 'denied'
        return prior.state === 'review' ? 'review' : 'duplicate'
      }
      let result: Status | { thread?: string; deadline: number }
      if ((last && last.owner !== owner) || (prior && prior.digest !== digest)) result = 'denied'
      else if (prior) result = prior.state === 'review' ? 'review' : 'duplicate'
      else if (last?.state === 'pending') result = 'busy'
      else if (fresh && !last?.thread) result = 'denied'
      else {
        const deadline = Date.now() + 150_000
        db.prepare("INSERT INTO inbox(id,room,owner,digest,thread,state,worker,deadline) VALUES($1,$2,$3,$4,$5,'pending',$6,$7)")
          .run(id, room, owner, digest, last?.thread ?? null, this.#worker, deadline)
        result = { thread: last?.thread ?? undefined, deadline }
      }
      return result
    })
  }

  // 继续咨询必须能读原会话。明确新建时不查询原会话，也不向工作区提交它的 ID。
  async #answer(actor: Actor, question: Question, active: () => boolean, replaced?: string): Promise<Thread | null> {
    const { employeeId, conversationId, requestId } = question
    if (!active()) return null
    if (conversationId) {
      const previous = await this.#workspace.history(actor, conversationId)
      if (!active() || previous.id !== conversationId || previous.employeeId !== employeeId) return null
    }
    const result = await this.#workspace.turn(actor, question, active)
    if (replaced && (result.id === replaced || result.messages.length !== 2)) return null
    if (this.#closed || result.employeeId !== employeeId || (conversationId && result.id !== conversationId)) {
      return null
    }
    this.#db.prepare("UPDATE inbox SET thread=$1 WHERE id=$2 AND worker=$3 AND state='pending'")
      .run(result.id, requestId, this.#worker)
    return result
  }

  // 在账本操作结束后读取本轮已提交正文，按当前授权代次和引用可见性核对。
  async #replyAnswer(actor: Actor, question: Question, result: Thread, joint: boolean) {
    const { employeeId, text } = question
    if (!joint && !(await this.#accessible(actor, employeeId))) return null
    const before = joint ? undefined : await this.#workspace.revision(actor)
    const current = await this.#workspace.history(actor, result.id)
    if (before !== undefined && before !== await this.#workspace.revision(actor)) return null
    const answer = current.messages.at(-1)
    const user = current.messages.at(-2)
    if (current.id !== result.id || current.employeeId !== employeeId ||
        answer?.role !== 'assistant' || answer.redacted || answer.id !== result.messages.at(-1)?.id ||
        user?.role !== 'user' || user.text !== text.trim()) return null
    return answer
  }

  async receive(raw: unknown): Promise<Status> {
    if (this.#closed || this.#ports.mode === 'synthetic') return 'denied'
    let incoming: Incoming | null
    try { incoming = this.#ports.verify(raw) }
    catch { return 'denied' }
    if (incoming?.kind !== 'private') return 'denied'
    const { tenantId, channel, accountId, employeeId, senderId, chatId, messageId, text } = incoming
    const fresh = Object.hasOwn(incoming, 'freshSession') && incoming.freshSession === true
    const route = Object.freeze({ tenantId, channel, accountId, employeeId, senderId, chatId })
    if (![...Object.values(route), messageId].every(s => valid(s)) || !valid(text, 4000)) return 'denied'
    const actor = this.#identitySafe(route)
    if (!actor) return 'denied'
    const authority = this.#ports.authority
    let accepted: { accountVersion: number; workspaceRevision: string } | undefined
    try {
      const accountVersion = authority?.enabledVersion(actor.userId)
      if (authority && (accountVersion == null || !Number.isSafeInteger(accountVersion) || accountVersion <= 0)) return 'denied'
      if (!(await this.#accessible(actor, employeeId))) return 'denied'
      if (accountVersion != null) accepted = { accountVersion, workspaceRevision: await this.#workspace.revision(actor) }
      if (this.#closed) return 'denied'
    } catch { return 'denied' }

    const room = hash(tenantId, channel, accountId, senderId, chatId)
    const requestId = 'channel-' + hash(room, messageId)
    const digest = fresh ? hash(text, 'freshSession') : hash(text)
    const claim = this.#claim(room, requestId, hash(actor.userId, employeeId), digest, fresh)
    if (typeof claim === 'string') return claim
    // 到期认领已进待核，旧实例即使恢复，也不能再生成或提交。
    const unexpired = () => !this.#closed && Date.now() < claim.deadline
    const current = () => unexpired() && (!authority || authority.current()) && unexpired()
    const active = () => current() && (authority
      ? authority.enabledVersion(actor.userId) === accepted?.accountVersion
      : this.#identitySafe(route)?.userId === actor.userId) && unexpired()
    let state: Status = 'denied'
    let receipt: string | null = null
    let timer: NodeJS.Timeout | undefined
    try {
      const question = { employeeId, conversationId: fresh ? undefined : claim.thread, requestId, text }
      const result = await this.#answer(actor, question, active, fresh ? claim.thread : undefined)
      if (result && !this.#closed) {
        this.#expire()
        if (!this.#db.prepare("SELECT 1 FROM inbox WHERE id=$1 AND worker=$2 AND state='pending'")
          .get(requestId, this.#worker)) return 'review'
        const answer = unexpired() ? await this.#replyAnswer(actor, question, result, !!authority) : null
        if (answer?.text && current()) {
          let permitted
          if (authority) {
            // 最终许可的布尔拒绝与核验异常都交原键人工核对。
            state = 'review'
            permitted = accepted !== undefined && await authority.authorizeReply(actor, {
              ...accepted, organization: authority.organization, room, requestId, worker: this.#worker,
              deadline: claim.deadline, employeeId, conversationId: result.id, answerId: answer.id,
            }) === true
            if (permitted) state = 'denied'
          } else permitted = active()
          if (permitted && current()) {
            const output = Object.freeze({ ...route, inReplyTo: messageId, requestId, text: answer.text })
            state = 'review'
            const deadline = Date.now() + 10_000
            const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 10_000) })
            const ack = await Promise.race([this.#ports.reply(output, current), timeout])
            if (Date.now() < deadline && ack?.status === 'sent' && valid(ack.receipt, 512)) {
              receipt = ack.receipt
              state = 'sent'
            }
          }
        }
      }
    } catch {
      // 最终联合核验或外发异常保持待核，按原请求查账。
    } finally {
      clearTimeout(timer)
    }
    if (this.#closed) return 'review'
    this.#expire()
    const saved = this.#db.prepare("UPDATE inbox SET state=$1,receipt=$2 WHERE id=$3 AND worker=$4 AND state='pending'")
      .run(state, receipt, requestId, this.#worker)
    return saved.changes ? state : 'review'
  }

  // 与 v1 共用写锁。先查原事件，再解释当前选择，控制事件不写咨询账本。
  // 本人及值班操作只接受独立验证器投影的原私聊上下文，不提供正文或人工发送入口。
  async handoff(raw:unknown):Promise<HandoffResult> {
    const ports = this.#ports
    if (this.#closed || ports.mode !== 'synthetic') return 'denied'
    try {
      const event = ports.verifyHandoff?.(raw)
      if (!event || event.kind !== 'private' || event.channel !== 'synthetic' || 'text' in event) return 'denied'
      const {tenantId,channel,accountId,senderId,chatId,messageId,action,expectedVersion:version,
        binding,accountVersion,employeeId,duty} = event
      const staff = action === 'claim' || action === 'return'
      if (![tenantId,accountId,senderId,chatId,messageId,binding].every(v=>valid(v)) ||
          !Number.isSafeInteger(version) || version < 1 || version >= 2147483646 ||
          !Number.isSafeInteger(accountVersion) || accountVersion <= 0 ||
          !['request','claim','return','cancel','resume','status'].includes(action) ||
          (staff ? !duty : duty !== undefined) || (action === 'resume' ? !valid(employeeId) : employeeId !== '')) return 'denied'
      const route = Object.freeze({tenantId,channel,accountId,senderId,chatId,employeeId})
      const actor = this.#identitySafe(route)
      if (!actor) return 'denied'
      const {authority} = ports
      const organization = authority.organization
      const room = hash(tenantId,channel,accountId,senderId,chatId)
      const principal = hash(actor.userId,String(accountVersion),binding)
      const id = 'channel-' + hash(room,messageId)
      const dutyKey = (d:Duty) => hash(d.organization,d.userId,String(d.version),d.grant)
      const operator = duty ? dutyKey(duty) : principal
      const digest = hash(action,String(version),employeeId,operator)
      const current = () => !this.#closed && authority.current() && ports.bound(route,binding) &&
        this.#identitySafe(route)?.userId === actor.userId && authority.enabledVersion(actor.userId) === accountVersion
      if (!current()) return 'denied'
      let revision = ''
      if (action === 'resume') {
        revision = await this.#workspace.revision(actor)
        if (!(await this.#workspace.employees(actor)).some(e=>e.id===employeeId) ||
            revision !== await this.#workspace.revision(actor)) return 'denied'
      }
      const db = this.#db
      const inspect = ():HandoffResult => {
        const last = db.prepare('SELECT * FROM private_rooms WHERE room=$1' + (action==='status'?'':' FOR UPDATE')).get(room)
        if (!last || last.principal !== principal || !current() ||
            !db.prepare(`SELECT FROM accounts a JOIN realm d ON d.id=1 WHERE a.tenantId=$1
              AND a.userId=$2 AND a.version=$3 AND a.enabled=1
              AND encode(sha256(convert_to(d.namespace || '/' || a.tenantId,'UTF8')),'hex')=$4`)
              .get(organization,actor.userId,accountVersion,tenantId)) return 'denied'
        const prior = db.prepare('SELECT * FROM private_handoffs WHERE room=$1 ORDER BY version DESC LIMIT 1').get(room)
        const review = !!db.prepare('SELECT FROM private_dispatches WHERE room=$1').get(room)
        const roster = staff || prior?.action==='claim' ? ports.dutyRoster?.(room) : []
        if (!roster) return 'denied'
        const authorized = (key:unknown) => roster.some(d =>
          d.organization === organization && valid(d.userId) && valid(d.grant) && Number.isSafeInteger(d.version) &&
          d.version > 0 && d.userId !== actor.userId && dutyKey(d) === key &&
          authority.enabledVersion(d.userId) === d.version &&
          !!db.prepare('SELECT FROM accounts WHERE tenantId=$1 AND userId=$2 AND enabled=1 AND version=$3')
            .get(organization,d.userId,d.version))
        if (staff && !authorized(operator)) return 'denied'
        const active = prior?.version === last.version
        const claimed = active && prior?.action === 'claim'
        const state:Responsibility = active && prior?.action==='request' ? 'waiting' :
          claimed && authorized(prior?.operator) ? 'claimed' : last.employee ? 'automatic' : 'paused'
        if (action==='status') return {state,version:Number(last.version),review}
        const seen = db.prepare('SELECT principal,digest FROM private_handoffs WHERE id=$1').get(id)
        if (seen) return seen.principal===principal && seen.digest===digest ? 'duplicate' : 'denied'
        if (db.prepare('SELECT FROM private_events WHERE id=$1 UNION ALL SELECT FROM inbox WHERE id=$1').get(id)) return 'denied'
        if (last.version !== version) return 'stale'
        if (review && action !== 'request' && action !== 'cancel') return 'review'
        if (action==='claim' && state!=='waiting' ||
            action==='return' && (state!=='claimed' || prior?.operator!==operator) ||
            action==='cancel' && state!=='waiting' ||
            action==='request' && (state==='waiting' || state==='claimed') ||
            action==='resume' && state!=='paused') return 'denied'
        let next = version
        const append = (key:string,kind:string,who:string,summary:string) =>
          db.prepare(`INSERT INTO private_handoffs(id,room,principal,version,action,operator,digest,created)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8)`).run(key,room,principal,++next,kind,who,summary,Date.now())
        // 查询本身不改账。失权后本人首次有效操作和停止旧责任在同一事务落账。
        if (claimed && state==='paused') append('stop-'+hash(room,String(version)),'stop',String(prior?.operator),hash('stop',id))
        append(id,action,operator,digest)
        db.prepare('UPDATE private_rooms SET version=$1,employee=$2,revision=$3,thread=NULL WHERE room=$4')
          .run(next,employeeId || null,revision,room)
        if (action==='request') return review ? 'waiting-review' : 'waiting'
        if (action==='claim') return 'claimed'
        if (action==='return') return 'returned'
        return action==='cancel' ? 'cancelled' : 'resumed'
      }
      return action==='status' ? db.read(inspect) : db.write(inspect)
    } catch { return 'denied' }
  }

  #claimSelection(input: {
    actor:Actor; organization:string; accountVersion:number; room:string; requestId:string
    principal:string; version:number; digest:string; revision:string; employeeId:string
    action:SelectionEvent['action']; current:()=>boolean
  }) {
    const {actor,organization,accountVersion,room,requestId,principal,version,digest,revision,employeeId,action,current} = input
    const db = this.#db
    return db.write((): SelectionStatus | 'lookup' | {deadline:number;thread?:string} => {
      this.#expire()
      if (!current() || !db.prepare(`SELECT FROM accounts a JOIN realm d ON d.id=1 WHERE a.tenantId=$1
        AND a.userId=$2 AND a.version=$3 AND a.enabled=1
        AND encode(sha256(convert_to(d.namespace || '/' || a.tenantId,'UTF8')),'hex')=$4`)
        .get(organization,actor.userId,accountVersion,actor.tenantId)) return 'denied'
      const prior = db.prepare('SELECT * FROM private_events WHERE id=$1').get(requestId)
      const entry = db.prepare('SELECT state FROM inbox WHERE id=$1').get(requestId)
      const last = db.prepare('SELECT * FROM private_rooms WHERE room=$1 FOR UPDATE').get(room)
      const slot = db.prepare('SELECT id FROM private_dispatches WHERE room=$1').get(room)
      if (!current()) return 'denied'
      if (prior) {
        if (prior.principal !== principal || prior.digest !== digest) return 'denied'
        if (slot?.id === requestId) return 'lookup'
        if (slot && action === 'pause') return 'paused-review'
        return entry?.state === 'review' ? 'review' : 'duplicate'
      }
      if (entry || db.prepare('SELECT FROM private_handoffs WHERE id=$1').get(requestId)) return 'denied'
      const handoff = db.prepare('SELECT action FROM private_handoffs WHERE room=$1 ORDER BY version DESC LIMIT 1').get(room)
      if (handoff && handoff.action !== 'resume') return slot ? 'review' : 'denied'
      if (!last && db.prepare("SELECT FROM inbox WHERE room=$1 AND state IN ('pending','review')").get(room)) return 'review'
      if ((last?.version ?? 0) !== version) return 'stale'
      if (slot && action !== 'pause') return 'review'
      const next = action === 'ask' ? version : version + 1
      if (action !== 'ask') {
        db.prepare(`INSERT INTO private_rooms(room,principal,version,employee,revision) VALUES($1,$2,$3,$4,$5)
          ON CONFLICT(room) DO UPDATE SET principal=$2,version=$3,employee=$4,revision=$5,thread=NULL`)
          .run(room,principal,next,employeeId || null,revision)
      } else {
        if (!last || last.principal !== principal || last.employee !== employeeId || last.revision !== revision) return 'denied'
        if (db.prepare(`SELECT FROM inbox i JOIN private_events e ON e.id=i.id
          WHERE i.room=$1 AND e.version=$2 AND i.state='pending'`).get(room,version)) return 'busy'
      }
      db.prepare(`INSERT INTO private_events(id,room,principal,version,action,employee,digest,created)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`).run(requestId,room,principal,next,action,employeeId || null,digest,Date.now())
      if (action === 'pause') return slot ? 'paused-review' : 'paused'
      if (action === 'select') return 'selected'
      const deadline = Date.now()+150_000
      // 认领时取走已确认线程。只有这一轮送达才重新挂回，待核或失败不能续接。
      const thread = typeof last?.thread === 'string' ? last.thread : undefined
      db.prepare('UPDATE private_rooms SET thread=NULL WHERE room=$1').run(room)
      db.prepare(`INSERT INTO inbox(id,room,owner,digest,thread,state,worker,deadline)
        VALUES($1,$2,$3,$4,$5,'pending',$6,$7)`).run(requestId,room,hash(actor.userId,employeeId),digest,thread ?? null,this.#worker,deadline)
      return {deadline,thread}
    })
  }

  // 仅内部合成端口。操作、原对象及代次由独立验证器提供，正文不参与选人。
  async receiveSelection(raw: unknown): Promise<SelectionStatus> {
    const ports = this.#ports
    let failure: Status = 'denied'
    if (this.#closed || ports.mode !== 'synthetic') return 'denied'
    try {
      const event = ports.verifySelection(raw)
      if (event?.kind !== 'private' || event.channel !== 'synthetic') return 'denied'
      const {tenantId,channel,accountId,senderId,chatId,messageId,action,expectedVersion:version,
        binding,accountVersion,employeeId,text} = event
      const route = Object.freeze({tenantId,channel,accountId,senderId,chatId,employeeId})
      if (![tenantId,accountId,senderId,chatId,messageId,binding].every(v => valid(v)) ||
          !Number.isSafeInteger(version) || version < 0 || version >= 2147483647 ||
          !Number.isSafeInteger(accountVersion) || accountVersion <= 0 ||
          !['select','pause','ask'].includes(action) || (action === 'pause' ? employeeId !== '' : !valid(employeeId)) ||
          (action === 'ask' ? !valid(text,4000) : text !== undefined)) return 'denied'
      const actor = this.#identitySafe(route)
      if (!actor) return 'denied'
      const authority = ports.authority
      const current = () => !this.#closed && authority.current() && ports.bound(route,binding) &&
        this.#identitySafe(route)?.userId === actor.userId && authority.enabledVersion(actor.userId) === accountVersion
      if (!current()) return 'denied'
      const principal = hash(actor.userId,String(accountVersion),binding)
      const room = hash(tenantId,channel,accountId,senderId,chatId)
      const requestId = 'channel-' + hash(room,messageId)
      const digest = hash(action,String(version),employeeId,text ?? '')
      const target = Object.freeze({...route,inReplyTo:messageId,requestId})
      const revision = action === 'pause' ? '' : await this.#workspace.revision(actor)
      const employee = action === 'pause' ? null : (await this.#workspace.employees(actor)).find(e => e.id === employeeId)
      if (action !== 'pause' && (!employee ||
          revision !== await this.#workspace.revision(actor))) return 'denied'
      if (!current()) return 'denied'
      const db = this.#db
      failure = 'review'
      const claim = this.#claimSelection({actor,organization:authority.organization,accountVersion,room,requestId,
        principal,version,digest,revision,employeeId,action,current})
      if (claim === 'lookup') {
        try {
          const proof = await ports.lookup(target)
          return current() && matches(target,proof) ? this.#settle(room,requestId,principal,version,proof.receipt) : 'review'
        } catch { return 'review' }
      }
      if (typeof claim === 'string') return claim
      const active = () => current() && !!db.prepare(`SELECT FROM private_rooms p JOIN inbox i ON i.room=p.room
        WHERE p.room=$1 AND p.version=$2 AND p.principal=$3 AND i.id=$4 AND i.worker=$5 AND i.state='pending'`)
        .get(room,version,principal,requestId,this.#worker) && Date.now()<claim.deadline
      const question = {employeeId,conversationId:claim.thread,requestId,text:text!,
        ...employee?.accessVersion && {expectedAccessVersion:employee.accessVersion}}
      let timer: NodeJS.Timeout | undefined
      let outcome: Status = 'denied'
      try {
        const result = await this.#answer(actor,question,active)
        const answer = result && active() ? await this.#replyAnswer(actor,question,result,true) : null
        if (answer?.text && result && active()) {
          outcome = 'review'
          const allowed = await authority.authorizeReply(actor,{
            organization:authority.organization,accountVersion,workspaceRevision:revision,room,requestId,
            worker:this.#worker,deadline:claim.deadline,employeeId,conversationId:result.id,answerId:answer.id,
            selection:{version,principal},
          })
          const reserved = () => !!db.prepare('SELECT FROM private_dispatches WHERE id=$1 AND room=$2')
            .get(requestId,room) && active()
          if (allowed === true && reserved()) {
            const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null),10_000) })
            const proof = await Promise.race([ports.dispatch(Object.freeze({...target,text:answer.text}),reserved),timeout])
            if (proof && matches(target,proof) && !this.#closed) return this.#settle(room,requestId,principal,version,proof.receipt)
          }
        }
      } catch {
        // 进入最终许可后，未知结果只可按原对象和原键核账。
      } finally { clearTimeout(timer) }
      if (this.#closed) return 'review'
      const saved = db.prepare("UPDATE inbox SET state=$1 WHERE id=$2 AND worker=$3 AND state='pending'")
        .run(outcome,requestId,this.#worker)
      return saved.changes ? outcome : 'review'
    } catch { return failure }
  }

  #settle(room:string,id:string,principal:string,version:number,receipt:string): Status {
    const db = this.#db
    return db.write(() => {
      const slot = db.prepare('SELECT FROM private_dispatches WHERE room=$1 AND id=$2').get(room,id)
      if (!slot) return 'duplicate'
      db.prepare('SELECT FROM private_rooms WHERE room=$1 FOR UPDATE').get(room)
      const saved = db.prepare(`UPDATE inbox SET state='sent',receipt=$1 WHERE room=$2 AND id=$3
        AND state IN ('pending','review') AND receipt IS NULL RETURNING thread`).get(receipt,room,id)
      if (!saved) return 'review'
      db.prepare('UPDATE private_rooms SET thread=$1 WHERE room=$2 AND principal=$3 AND version=$4')
        .run(saved.thread,room,principal,version)
      db.prepare('DELETE FROM private_dispatches WHERE room=$1 AND id=$2').run(room,id)
      return 'sent'
    })
  }

  close() {
    if (this.#closed) return
    this.#db.prepare("UPDATE inbox SET state='review' WHERE state='pending' AND worker=$1").run(this.#worker)
    this.#db.close()
    this.#closed = true
  }
}
