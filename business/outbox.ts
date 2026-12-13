import { randomUUID } from 'node:crypto'
import type { PostgresState } from '../postgres/state.ts'

// 只供合成夹具使用。调用方仅传请求号，身份和原申请由同连接上的可信解析器核准。
export type SyntheticApproval = {
  tenant: string; principal: string; grant: string
  source: 'desk' | 'batch'; application: string; item: string; revision: string
  object: string; period: string
  executor: string; employee: string; target: string; account: string
  digest: string; sourceVersion: string; attachmentVersion: string
  approvalChain: string; decision: 'approved'; toolVersion: string; expires: number
}
type Resolve = (db: PostgresState, command: string, mode: 'register' | 'inspect') => SyntheticApproval | null
type Result = {state: 'registered'; action: string} | {state: 'review' | 'conflict' | 'denied'}
const review = {state:'review'} as const
const denied = {state:'denied'} as const
const conflict = {state:'conflict'} as const

function valid(value: unknown) {
  return typeof value === 'string' && value.isWellFormed() && value.trim() === value &&
    value.length > 0 && Buffer.byteLength(value) <= 128 && !value.includes('\0')
}

function bind(a: SyntheticApproval | null) {
  if (!a || (a.source !== 'desk' && a.source !== 'batch') || a.decision !== 'approved' ||
    !Number.isSafeInteger(a.expires) || a.expires <= Date.now()) return null
  const {tenant,principal,revision,expires} = a
  const ref = [a.source,a.application,a.item,'synthetic-register']
  const key = ['synthetic-item',a.object,a.period,'synthetic-register']
  const snapshot = ['v1',principal,a.grant,a.executor,a.employee,a.target,a.account,a.digest,
    a.sourceVersion,a.attachmentVersion,a.approvalChain,a.decision,a.toolVersion]
  if (![tenant,revision,...ref,...key,...snapshot].every(valid)) return null
  return {tenant,principal,revision,ref:JSON.stringify(ref),key:JSON.stringify(key),
    snapshot:JSON.stringify([...snapshot,expires])}
}

type Binding = NonNullable<ReturnType<typeof bind>>
class LostGrant extends Error {}

export class SyntheticOutbox {
  #db: PostgresState
  #resolve: Resolve
  #allowWrites: (db: PostgresState) => boolean

  constructor(db: PostgresState, resolve: Resolve, allowWrites: (db: PostgresState) => boolean = () => false) {
    this.#db = db
    this.#resolve = resolve
    this.#allowWrites = allowWrites
  }

  register(command: string): Result {
    const db = this.#db
    if (!valid(command) || db.isTransaction) return denied
    try {
      return db.write(() => {
        const approved = bind(this.#resolve(db,command,'register'))
        if (!approved) return denied
        if (this.#allowWrites(db) !== true) return review
        const result = this.#match(command,approved,true)
        const current = bind(this.#resolve(db,command,'register'))
        if (!current || JSON.stringify(current) !== JSON.stringify(approved) ||
          this.#allowWrites(db) !== true) throw new LostGrant()
        return result
      })
    } catch (error) {
      // 包括 COMMIT 回包丢失。没有第二次提交，也不从异常推断事务结果。
      return error instanceof LostGrant ? denied : review
    }
  }

  inspect(command: string): Result {
    const db = this.#db
    if (!valid(command) || db.isTransaction) return denied
    try {
      const found = db.read(() => {
        const approved = bind(this.#resolve(db,command,'inspect'))
        return approved && {approved,result:this.#match(command,approved,false)}
      })
      if (!found) return denied
      // 同一 REPEATABLE READ 快照看不到核对途中已提交的撤权。
      const current = db.read(() => bind(this.#resolve(db,command,'inspect')))
      return current && JSON.stringify(current) === JSON.stringify(found.approved) ? found.result : denied
    } catch { return review }
  }

  #match(command: string, b: Binding, write: boolean): Result {
    const {tenant,principal,ref,revision,key,snapshot} = b
    const db = this.#db
    const request = db.prepare('SELECT ref FROM synthetic_requests WHERE tenant=$1 AND principal=$2 AND command=$3')
      .get(tenant,principal,command)
    if (request && request.ref !== ref) return conflict
    if (!write && !request) return review

    const application = db.prepare(`SELECT p.aid,p.revision,a.principal FROM synthetic_applications p
      JOIN synthetic_actions a USING(tenant,aid) WHERE p.tenant=$1 AND p.ref=$2`).get(tenant,ref)
    if (application && application.principal !== principal) return denied
    if (request && !application) return review
    const action = db.prepare(`SELECT a.aid,a.principal,a.snapshot,e.snapshot_version,
      EXISTS(SELECT FROM synthetic_applications p JOIN synthetic_requests r USING(tenant,ref)
        WHERE p.tenant=a.tenant AND p.ref=a.first_ref AND p.aid=a.aid AND r.principal=a.principal) AS intact
      FROM synthetic_actions a LEFT JOIN synthetic_events e USING(tenant,aid)
      WHERE a.tenant=$1 AND a.business_key=$2`).get(tenant,key)
    if (action && action.principal !== principal) return denied
    if (application && (application.aid !== action?.aid || application.revision !== revision)) return conflict
    if (action && (action.snapshot_version !== 'v1' || !action.intact)) return review
    if (action && action.snapshot !== snapshot) return conflict
    if (request && action) return {state:'registered',action:String(action.aid)}
    if (!write) return review

    // PostgresState.write 在读之前取得状态写锁。跨连接命中胜者时仅补本次获准的关联。
    const aid = action ? String(action.aid) : 'synthetic-' + randomUUID()
    if (!action) {
      db.prepare('INSERT INTO synthetic_actions(tenant,aid,business_key,principal,snapshot,first_ref) VALUES($1,$2,$3,$4,$5,$6)')
        .run(tenant,aid,key,principal,snapshot,ref)
      db.prepare("INSERT INTO synthetic_events(tenant,aid,snapshot_version) VALUES($1,$2,'v1')").run(tenant,aid)
    }
    if (!application) db.prepare('INSERT INTO synthetic_applications(tenant,ref,aid,revision) VALUES($1,$2,$3,$4)')
      .run(tenant,ref,aid,revision)
    db.prepare('INSERT INTO synthetic_requests(tenant,principal,command,ref) VALUES($1,$2,$3,$4)')
      .run(tenant,principal,command,ref)
    return {state:'registered',action:aid}
  }
}
