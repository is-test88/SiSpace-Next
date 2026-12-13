import { createHash, randomUUID } from 'node:crypto'
import type { PostgresState } from '../postgres/state.ts'

type Identity = { tenantId: string; userId: string }
export type EmployeeActor = Identity & { kind: 'employee'; employeeId: string }
export type Operator = Identity & { kind: 'operator' }
export type Draft = { operation: string; target: string; content: string }
type Origin = { tenantId: string; ownerId: string; employeeId: string }
type Outcome = 'completed' | 'review'

export type Action = Origin & Draft & {
  id: string
  operatorId: string
  digest: string
  state: 'draft' | 'confirmed' | 'requested' | 'executing' | Outcome
  createdAt: number
  confirmedAt: number | null
  requestedAt: number | null
  claimedAt: number | null
  deadline: number | null
  finishedAt: number | null
  receipt: string | null
  reason: 'timeout' | 'unknown' | null
}

// 可信的服务端提供授权与适配器。审批人不取自员工的草稿。
export type ResolveOperator = (proposal: Readonly<Origin & Draft>) => string | null
export type ActionLookupKey = Pick<Action, 'id' | 'tenantId' | 'operatorId' | 'operation' | 'target' | 'digest'>
export type Adapter = (request: Readonly<Origin & Draft & ActionLookupKey>) =>
  Promise<{ status: 'completed'; receipt: string } | { status: 'unknown' }>

export type LookupReceipt = ActionLookupKey & {
  status: 'completed'
  receipt: string
  validUntil: number
  proof: string
}
export type Reconciliation = {
  authorize: (key: Readonly<ActionLookupKey>) => string | null
  lookup: (key: Readonly<ActionLookupKey>, signal: AbortSignal) => Promise<unknown>
  verify: (key: Readonly<ActionLookupKey>, candidate: Readonly<LookupReceipt>) => boolean
}
const nextSteps = {
  not_found: '未查到原动作。请稍后按同一编号核对或交由人工查账。',
  conflict: '回执无法与原动作核实。请按原编号交由人工查账。',
  failed: '查账未成功。请稍后按同一编号核对。',
  expired: '响应超时或凭证过期。请按同一编号获取有效回执。',
}
type ReviewResult = keyof typeof nextSteps
export type ReconcileResult =
  | { state: 'completed'; result: 'verified' | 'already_completed'; receipt: string; checkedAt: number }
  | { state: 'review'; result: ReviewResult; checkedAt: number; nextStep: string }

const actionErrorSteps: ReadonlyMap<string, string> = new Map([
  ['NOT_FOUND', '请核对动作编号并使用原操作者账号。'],
  ['FORBIDDEN', '请由有权的原操作者重新核对。'],
  ['INVALID_STATE', '请刷新动作状态，再按原编号核对。'],
  ['RECONCILIATION_UNAVAILABLE', '请联系维护者检查查账配置。'],
  ['ACTION_CLOSED', '请重开服务后按原编号核对。'],
  ['ACTION_TRANSACTION_ACTIVE', '请结束当前事务后按原编号核对。'],
])

export class ActionError extends Error {
  readonly code: string
  readonly nextStep: string | undefined

  constructor(code: string) {
    super(code)
    this.name = 'ActionError'
    this.code = code
    this.nextStep = actionErrorSteps.get(code)
  }
}

function valid(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.isWellFormed() && value.trim() !== '' &&
    value.length <= max && !value.includes('\0')
}

function proposal(row: Origin & Draft): Origin & Draft {
  const { tenantId, ownerId, employeeId, operation, target, content } = row
  return Object.freeze({ tenantId, ownerId, employeeId, operation, target, content })
}

function lookupKey({ id, tenantId, operatorId, operation, target, digest }: Action): Readonly<ActionLookupKey> {
  return Object.freeze({ id, tenantId, operatorId, operation, target, digest })
}

function matchesKey(value: Partial<Record<keyof ActionLookupKey, unknown>>, key: ActionLookupKey) {
  return value.id === key.id && value.tenantId === key.tenantId && value.operatorId === key.operatorId &&
    value.operation === key.operation && value.target === key.target && value.digest === key.digest
}

function checkReceipt(value: unknown, key: ActionLookupKey, adapter: Reconciliation): LookupReceipt | ReviewResult {
  if (!value || typeof value !== 'object') return 'failed'
  const { status, id, tenantId, operatorId, operation, target, digest, receipt, validUntil, proof } =
    value as Record<string, unknown>
  if (status !== 'completed') {
    if (status === 'not_found' || status === 'conflict' || status === 'expired') return status
    return 'failed'
  }
  if (!matchesKey({ id, tenantId, operatorId, operation, target, digest }, key) ||
      typeof receipt !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(receipt) ||
      !valid(proof, 4096) ||
      typeof validUntil !== 'number' || !Number.isSafeInteger(validUntil)) return 'conflict'
  if (validUntil <= Date.now()) return 'expired'

  const candidate = Object.freeze({ ...key, status, receipt, validUntil, proof })
  return adapter.verify(key, candidate) === true ? candidate : 'conflict'
}

function completed(row: Action): ReconcileResult {
  // 旧记录也必须满足状态约束，无法核实的账本内容交给人工处理。
  if (row.receipt === null || row.finishedAt === null) throw new ActionError('INVALID_STATE')
  return { state: 'completed', result: 'already_completed', receipt: row.receipt, checkedAt: Date.now() }
}

const lookupTimeout = 10_000

export class BusinessActions {
  #db: PostgresState
  #resolve: ResolveOperator
  #adapter: Adapter
  #reconciliation: Reconciliation | undefined
  #lookups = new Set<AbortController>()
  #pending = new Map<string, () => void>()
  #closed = false

  constructor(db: PostgresState, resolve: ResolveOperator, adapter: Adapter, reconciliation?: Reconciliation) {
    this.#db = db
    this.#resolve = resolve
    this.#adapter = adapter
    this.#reconciliation = reconciliation
    this.#expire()
  }

  #expire() {
    const now = Date.now()
    this.#db.prepare(`
      UPDATE actions SET state = 'review', reason = 'timeout', finishedAt = $1
      WHERE state = 'executing' AND deadline <= $2`).run(now, now)
  }

  submit(actor: EmployeeActor, input: Draft): Action {
    if (actor?.kind !== 'employee' || !valid(actor.tenantId, 256) ||
        !valid(actor.userId, 256) || !valid(actor.employeeId, 256)) throw new ActionError('FORBIDDEN')
    if (!valid(input?.operation, 128) || !valid(input.target, 512) || !valid(input.content, 12000)) {
      throw new ActionError('INVALID_DRAFT')
    }
    const draft = proposal({
      tenantId: actor.tenantId, ownerId: actor.userId, employeeId: actor.employeeId,
      operation: input.operation, target: input.target, content: input.content,
    })
    const operatorId = this.#resolve(draft)
    if (!operatorId || !valid(operatorId, 256)) throw new ActionError('FORBIDDEN')
    const id = randomUUID()
    // 草稿不可编辑。变更目标或正文必须另建草稿并重新确认。
    const digest = createHash('sha256').update(JSON.stringify([id, operatorId, draft])).digest('hex')
    this.#db.prepare(`
      INSERT INTO actions (id, tenantId, ownerId, employeeId, operation, target, content,
                           operatorId, digest, state, createdAt)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'draft', $10)`).run(
      id, draft.tenantId, draft.ownerId, draft.employeeId, draft.operation,
      draft.target, draft.content, operatorId, digest, Date.now())
    return this.read(actor, id)
  }

  read(actor: Operator | EmployeeActor, id: string): Action {
    return this.#read(actor, id, true)
  }

  #read(actor: Operator | EmployeeActor, id: string, expire: boolean): Action {
    if (!valid(actor?.tenantId, 256) || !valid(actor.userId, 256) || !valid(id, 128)) {
      throw new ActionError('NOT_FOUND')
    }
    if (expire) this.#expire()
    const row = this.#db.prepare('SELECT * FROM actions WHERE tenantId = $1 AND id = $2')
      .get(actor.tenantId, id) as Action | undefined
    if (!row) throw new ActionError('NOT_FOUND')
    if (actor.kind === 'employee' && row.ownerId === actor.userId &&
        row.employeeId === actor.employeeId) return { ...row }
    if (actor.kind !== 'operator' || row.operatorId !== actor.userId) throw new ActionError('NOT_FOUND')
    if (this.#resolve(proposal(row)) !== actor.userId) throw new ActionError('FORBIDDEN')
    return { ...row }
  }

  #check(actor: Operator, id: string, expire = true) {
    if (actor?.kind !== 'operator') throw new ActionError('FORBIDDEN')
    return this.#read(actor, id, expire)
  }

  confirm(actor: Operator, id: string, proof: { approved: boolean; digest: string }): Action {
    const row = this.#check(actor, id)
    if (proof?.approved !== true || proof.digest !== row.digest) throw new ActionError('UNCONFIRMED')
    const result = this.#db.prepare(`
      UPDATE actions SET state = 'confirmed', confirmedAt = $1
      WHERE id = $2 AND state = 'draft' AND digest = $3 AND operatorId = $4 AND tenantId = $5`)
      .run(Date.now(), id, row.digest, actor.userId, actor.tenantId)
    if (!result.changes) throw new ActionError('INVALID_STATE')
    return this.read(actor, id)
  }

  request(actor: Operator, id: string): Action {
    this.#check(actor, id)
    const result = this.#db.prepare(`
      UPDATE actions SET state = 'requested', requestedAt = $1
      WHERE id = $2 AND state = 'confirmed' AND operatorId = $3 AND tenantId = $4`)
      .run(Date.now(), id, actor.userId, actor.tenantId)
    if (!result.changes) throw new ActionError('INVALID_STATE')
    return this.read(actor, id)
  }

  async execute(actor: Operator, id: string): Promise<Outcome> {
    const row = this.#check(actor, id)
    const now = Date.now()
    const deadline = now + 30_000
    // 条件更新本身即为认领。先持久化，再调用适配器，整个生命周期不允许退回 requested。
    const claim = this.#db.prepare(`
      UPDATE actions SET state = 'executing', claimedAt = $1, deadline = $2
      WHERE id = $3 AND state = 'requested' AND operatorId = $4 AND tenantId = $5`)
      .run(now, deadline, id, actor.userId, actor.tenantId)
    if (!claim.changes) throw new ActionError('INVALID_STATE')

    const stop = Promise.withResolvers<null>()
    const timer = setTimeout(() => stop.resolve(null), Math.max(0, deadline - Date.now()))
    this.#pending.set(id, () => stop.resolve(null))
    let receipt: string | null = null
    let reason: 'timeout' | 'unknown' = 'unknown'
    try {
      const result = await Promise.race([
        this.#adapter(Object.freeze({ ...proposal(row), ...lookupKey(row) })), stop.promise,
      ])
      if (result === null) reason = 'timeout'
      if (result?.status === 'completed' && valid(result.receipt, 512)) receipt = result.receipt
    } catch {
      // 失败可能发生在产生外部效果之后。不能依据异常判断“尚未执行”。
    } finally {
      clearTimeout(timer)
      this.#pending.delete(id)
    }
    if (this.#closed) return 'review'
    const finishedAt = Date.now()
    if (finishedAt >= deadline) {
      receipt = null
      reason = 'timeout'
    }
    const outcome = receipt ? 'completed' : 'review'
    const saved = this.#db.prepare(`
      UPDATE actions SET state = $1, receipt = $2, reason = $3, finishedAt = $4
      WHERE id = $5 AND state = 'executing'`)
      .run(outcome, receipt, receipt ? null : reason, finishedAt, id)
    return saved.changes ? outcome : 'review'
  }

  #reconcileTransaction<T>(run: () => T): T {
    if (this.#closed) throw new ActionError('ACTION_CLOSED')
    if (this.#db.isTransaction) throw new ActionError('ACTION_TRANSACTION_ACTIVE')
    return this.#db.write(run)
  }

  async #lookupReceipt(adapter: Reconciliation, key: ActionLookupKey, deadline: number) {
    const controller = new AbortController()
    const stopped = Promise.withResolvers<{ status: 'expired' }>()
    controller.signal.addEventListener('abort', () => stopped.resolve({ status: 'expired' }), { once: true })
    this.#lookups.add(controller)
    const timer = setTimeout(() => controller.abort(), Math.max(0, deadline - Date.now()))
    try {
      const response = await Promise.race([adapter.lookup(key, controller.signal), stopped.promise])
      return Date.now() >= deadline ? 'expired' : checkReceipt(response, key, adapter)
    } catch {
      return 'failed'
    } finally {
      clearTimeout(timer)
      this.#lookups.delete(controller)
    }
  }

  get canReconcile() {
    const adapter = this.#reconciliation
    return !this.#closed && typeof adapter?.authorize === 'function' &&
      typeof adapter.lookup === 'function' && typeof adapter.verify === 'function'
  }

  async reconcile(actor: Operator, id: string, verifyAccess?: () => void): Promise<ReconcileResult> {
    const { row, key, grant, adapter } = this.#reconcileTransaction(() => {
      const row = this.#check(actor, id, false)
      if (row.state !== 'review' && row.state !== 'completed') throw new ActionError('INVALID_STATE')
      const adapter = this.#reconciliation
      if (!adapter) throw new ActionError('RECONCILIATION_UNAVAILABLE')
      const key = lookupKey(row)
      const grant = adapter.authorize(key)
      if (!valid(grant, 256)) throw new ActionError('FORBIDDEN')
      verifyAccess?.()
      return { row, key, grant, adapter }
    })
    if (row.state === 'completed') return completed(row)

    const deadline = Date.now() + lookupTimeout
    const candidate = await this.#lookupReceipt(adapter, key, deadline)
    return this.#reconcileTransaction(() => {
      const current = this.#check(actor, id, false)
      if (!matchesKey(current, key)) throw new ActionError('INVALID_STATE')
      if (adapter.authorize(key) !== grant) throw new ActionError('FORBIDDEN')
      verifyAccess?.()
      if (current.state === 'completed') return completed(current)
      if (current.state !== 'review') throw new ActionError('INVALID_STATE')

      const checkedAt = Date.now()
      const result = checkedAt >= deadline || (typeof candidate !== 'string' && checkedAt >= candidate.validUntil)
        ? 'expired' : candidate
      if (typeof result === 'string') {
        return { state: 'review', result, checkedAt, nextStep: nextSteps[result] }
      }
      const saved = this.#db.prepare(`
        UPDATE actions SET state = 'completed', receipt = $1, reason = NULL, finishedAt = $2
        WHERE tenantId = $3 AND id = $4 AND operatorId = $5 AND operation = $6 AND target = $7 AND digest = $8
          AND state = 'review'`).run(result.receipt, checkedAt, key.tenantId, key.id, key.operatorId,
        key.operation, key.target, key.digest)
      if (!saved.changes) throw new ActionError('INVALID_STATE')
      return { state: 'completed', result: 'verified', receipt: result.receipt, checkedAt }
    })
  }

  close() {
    if (this.#closed) return
    for (const [id, stop] of this.#pending) {
      this.#db.prepare(`
        UPDATE actions SET state = 'review', reason = 'unknown', finishedAt = $1
        WHERE id = $2 AND state = 'executing'`).run(Date.now(), id)
      stop()
    }
    this.#closed = true
    for (const lookup of this.#lookups) lookup.abort()
    this.#db.close()
  }
}
