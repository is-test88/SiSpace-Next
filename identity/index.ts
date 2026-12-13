import { Personal } from './personal.ts'
import { Workflows } from '../workflows/index.ts'
import { Schedules } from '../schedules/index.ts'
import { Collaboration } from '../collaboration/index.ts'
import { argon2, createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { PostgresState } from '../postgres/state.ts'
import { ModelLedger } from '../gateway/ledger.ts'
import { Problem, type Actor } from '../platform/validation.ts'

// 企业账号仅接受已验证的签发者和主体，口令登录不接受企业账号。
function identityKey(issuer: string, subject: string) {
  const idp = new URL(issuer)
  if (idp.protocol !== 'https:' || idp.username || idp.password || /[?#\s]/.test(issuer) ||
      typeof subject !== 'string' || !/^[\x20-\x7e]{1,255}$/.test(subject) || !subject.trim()) {
    throw new Error('无效的企业身份标识。')
  }
  return digest(JSON.stringify([issuer, subject]))
}
const maxIdle = 30 * 60_000
const lifetime = 8 * 60 * 60_000
const token = () => randomBytes(32).toString('base64url')
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const identifier = (s: string) => typeof s === 'string' && /^[a-z0-9_-]{1,48}$/.test(s)

type Person = Actor & { name: string }
type Session = Person & { started: number; lastSeen: number }
type Credentials = { salt: string; verifier: string; version: number; enabled: number }

function derive(password: string, salt: string) {
  return new Promise<Buffer>((resolve, reject) => {
    argon2('argon2id', {
      message: password, nonce: Buffer.from(salt, 'hex'),
      memory: 32768, passes: 3, parallelism: 1, tagLength: 32,
    }, (err, result) => err ? reject(err) : resolve(result))
  })
}
function invalid(): never {
  throw new Problem(401, 'INVALID_LOGIN', '组织、账号或密码不正确。')
}
function limited(): never {
  throw new Problem(429, 'TRY_LATER', '登录尝试过多，请稍后再试。')
}

export class Directory {
  #db: PostgresState
  readonly models: ModelLedger
  readonly personal: Personal
  readonly workflows: Workflows
  readonly schedules: Schedules
  readonly collaboration: Collaboration
  #realm: string
  #scope: string
  #pending = 0
  #attempts = new Map<string, number[]>()
  #clock: () => number

  constructor(db: PostgresState, clock = Date.now, scope = '') {
    this.#scope = scope
    this.#clock = clock
    this.#db = db
    this.models = new ModelLedger(db, clock)
    this.personal = new Personal(db, clock)
    this.workflows = new Workflows(db, clock)
    this.schedules = new Schedules(db, clock)
    this.collaboration = new Collaboration(db, clock)
    this.#realm = String(this.#db.prepare('SELECT namespace FROM realm WHERE id=1').get()!.namespace)
  }

  // 目录丢失或重建后，同名组织及同名账号不能自动继承以前的业务数据。
  tenant(organization: string) {
    return digest(this.#realm + '/' + organization)
  }

  subject(actor: Actor): Actor {
    return { tenantId: this.tenant(actor.tenantId), userId: actor.userId }
  }

  enabled(actor: Actor): boolean {
    return !!this.#db.prepare('SELECT 1 FROM accounts WHERE tenantId=$1 AND userId=$2 AND enabled=1')
      .get(actor.tenantId, actor.userId)
  }

  // 供受信中继受理时固定账号代次。临发仍须和工作区及认领一起核验。
  enabledVersion(actor: Actor): number | null {
    const version = this.#db.prepare('SELECT version FROM accounts WHERE tenantId=$1 AND userId=$2 AND enabled=1')
      .get(actor.tenantId, actor.userId)?.version
    return typeof version === 'number' && Number.isSafeInteger(version) && version > 0 ? version : null
  }

  // 只交给同库事务会话索引、双方代次与时间策略，不传浏览器凭据。
  sharingAuthority(actor: Actor, secret: string, target: string) {
    const sessionHash = this.#key(secret)
    const row = this.#db.prepare(`SELECT s.version, t.version AS target_version
      FROM sessions s JOIN accounts a USING(tenantId,userId)
      LEFT JOIN accounts t ON t.tenantId=s.tenantId AND t.userId=$4 AND t.enabled=1
      WHERE s.keyHash=$1 AND s.tenantId=$2 AND s.userId=$3 AND a.enabled=1 AND a.version=s.version`)
      .get(sessionHash, actor.tenantId, actor.userId, target)
    if (!row || typeof row.version !== 'number') throw new Problem(401, 'LOGIN_REQUIRED', '请重新登录。')
    if (target === actor.userId || typeof row.target_version !== 'number')
      throw new Problem(404, 'NOT_FOUND', '此成员不可用。')
    return { organization: actor.tenantId, owner: actor.userId, target, version: row.version,
      targetVersion: row.target_version, sessionHash, now: this.#clock, lifetime, maxIdle }
  }

  modelAdmin(actor: Actor) {
    return !!this.#db.prepare(`SELECT 1 FROM model_admins JOIN accounts USING(tenantId,userId)
      WHERE enabled=1 AND tenantId=$1 AND userId=$2`).get(actor.tenantId, actor.userId)
  }

  // Only the deployment operator can grant the role. Re-authenticate even on promotion.
  setModelAdmin(actor: Actor, grant: boolean) {
    const { tenantId, userId } = actor
    this.#db.write(() => {
      const account = this.#db.prepare('SELECT enabled FROM accounts WHERE tenantId=$1 AND userId=$2')
        .get(tenantId, userId)
      if (!account || (grant && !account.enabled)) throw Error('账号不存在或已停用。')
      const sql = grant ? 'INSERT INTO model_admins VALUES ($1,$2) ON CONFLICT DO NOTHING'
        : 'DELETE FROM model_admins WHERE tenantId=$1 AND userId=$2'
      if (this.#db.prepare(sql).run(tenantId, userId).changes) {
        this.#db.prepare('UPDATE accounts SET version=version+1 WHERE tenantId=$1 AND userId=$2').run(tenantId, userId)
      }
    })
  }

  // 管理入口只在本机命令行开放。密码随机生成，明文只随本次结果返回。
  async provision(actor: Actor, name?: string): Promise<string> {
    const { tenantId, userId } = actor
    if (!identifier(tenantId) || !identifier(userId)) throw new Error('组织和账号须为 1–48 位小写字母、数字、短横线或下划线。')
    const password = token()
    const salt = randomBytes(16).toString('hex')
    const verifier = (await derive(password, salt)).toString('hex')
    if (name === undefined) {
      const updated = this.#db.prepare(`UPDATE accounts SET salt=$1, verifier=$2, version=version+1
        WHERE tenantId=$3 AND userId=$4 AND enabled=1 AND verifier<>''`).run(salt, verifier, tenantId, userId)
      if (!updated.changes) throw new Error('账号不存在或已停用。')
    } else {
      if (!name.trim() || name.length > 64 || /[\x00-\x1f]/.test(name)) throw new Error('显示名称应为 1–64 个字符。')
      const created = this.#db.prepare(`INSERT INTO accounts(tenantId,userId,name,salt,verifier)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`).run(tenantId, userId, name.trim(), salt, verifier)
      if (!created.changes) throw new Error('账号已存在，不可覆盖或重新分配。')
    }
    return password
  }

  #key(secret: string) {
    return digest(JSON.stringify([this.#scope, secret]))
  }

  provisionFederated(actor: Actor, name: string, issuer: string, subject: string) {
    const { tenantId, userId } = actor
    if (!identifier(tenantId) || !identifier(userId) || !name?.trim() || name.length > 64 ||
        /[\x00-\x1f]/.test(name)) throw new Error('请检查组织、账号及显示名称。')
    const key = identityKey(issuer, subject)
    try {
      this.#db.write(() => {
        this.#db.prepare("INSERT INTO accounts(tenantId,userId,name,salt,verifier) VALUES($1,$2,$3,'','')")
          .run(tenantId, userId, name.trim())
        this.#db.prepare('INSERT INTO federated(identityKey,tenantId,userId) VALUES($1,$2,$3)')
          .run(key, tenantId, userId)
      })
    } catch {
      throw new Error('绑定失败，请检查目录和身份是否已被使用。')
    }
  }

  loginFederated(issuer: string, subject: string) {
    const key = identityKey(issuer, subject)
    const secret = token()
    const now = this.#clock()
    this.#db.prepare('DELETE FROM sessions WHERE started<=$1 OR lastSeen<=$2').run(now - lifetime, now - maxIdle)
    const insert = this.#db.prepare(`INSERT INTO sessions
      SELECT $1,tenantId,userId,version,$2,$3 FROM federated JOIN accounts USING (tenantId,userId)
      WHERE identityKey=$4 AND enabled=1 AND verifier=''`).run(this.#key(secret), now, now, key)
    if (!insert.changes) invalid()
    return secret
  }

  disable(actor: Actor) {
    const result = this.#db.prepare(`UPDATE accounts SET enabled=0,version=version+1,verifier=''
      WHERE tenantId=$1 AND userId=$2 AND enabled=1`).run(actor.tenantId, actor.userId)
    if (!result.changes) throw new Error('账号不存在或已停用。')
  }

  people(actor: Actor) {
    const rows = this.#db.prepare(`SELECT userId, name FROM accounts
      WHERE tenantId=$1 AND userId<>$2 AND enabled=1 ORDER BY userId`)
      .all(actor.tenantId, actor.userId) as { userId: string; name: string }[]
    return rows.map(row => ({ ...row }))
  }

  async login(tenantId: string, userId: string, password: string) {
    if (!identifier(tenantId) || !identifier(userId) || typeof password !== 'string' ||
        !password.length || password.length > 256) invalid()
    const now = this.#clock()
    const key = tenantId + '/' + userId
    for (const [k, times] of this.#attempts) {
      const recent = times.filter(t => t > now - 60_000)
      if (recent.length) this.#attempts.set(k, recent)
      else this.#attempts.delete(k)
    }
    const attempts = this.#attempts.get(key) ?? []
    if (attempts.length >= 5 || this.#pending >= 3 || this.#attempts.size >= 512) limited()
    this.#attempts.set(key, [...attempts, now])
    const account = this.#db.prepare('SELECT salt,verifier,version,enabled FROM accounts WHERE tenantId=$1 AND userId=$2')
      .get(tenantId, userId) as Credentials | undefined
    this.#pending++
    try {
      const value = await derive(password, account?.salt || randomBytes(16).toString('hex'))
      const expected = account?.verifier ? Buffer.from(account.verifier, 'hex') : Buffer.alloc(32)
      if (!timingSafeEqual(value, expected) || !account?.enabled || !account.verifier) invalid()
      const secret = token()
      const issued = this.#clock()
      this.#db.prepare('DELETE FROM sessions WHERE started<=$1 OR lastSeen<=$2').run(issued - lifetime, issued - maxIdle)
      // 异步验证期间若账号已停用或重新发放凭据，旧的登录尝试不能获得会话。
      const insert = this.#db.prepare(`INSERT INTO sessions
        SELECT $1,tenantId,userId,version,$2,$3 FROM accounts
        WHERE tenantId=$4 AND userId=$5 AND enabled=1 AND version=$6`)
        .run(this.#key(secret), issued, issued, tenantId, userId, account.version)
      if (!insert.changes) invalid()
      this.#attempts.delete(key)
      return secret
    } finally {
      this.#pending--
    }
  }

  session(secret: string, touch = false) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(secret)) return null
    const key = this.#key(secret)
    const row = this.#db.prepare(`SELECT s.tenantId, s.userId, a.name, s.started, s.lastSeen
      FROM sessions s JOIN accounts a USING (tenantId,userId)
      WHERE keyHash=$1 AND a.enabled=1 AND a.version=s.version`).get(key) as Session | undefined
    if (!row) return null
    const now = this.#clock()
    if (row.started + lifetime <= now || row.lastSeen + maxIdle <= now) {
      this.logout(secret)
      return null
    }
    if (touch && row.lastSeen < now - 1000) {
      this.#db.prepare('UPDATE sessions SET lastSeen=$1 WHERE keyHash=$2').run(now, key)
    }
    return {
      actor: { tenantId: row.tenantId, userId: row.userId },
      name: row.name, csrf: digest('page:' + secret),
    }
  }

  logout(secret: string) {
    this.#db.prepare('DELETE FROM sessions WHERE keyHash=$1').run(this.#key(secret))
  }
  close() { this.#db.close() }
}
