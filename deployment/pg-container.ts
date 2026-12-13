import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { Client } from 'pg'
import { PostgresState } from '../postgres/state.ts'
import { Database } from '../postgres/database.ts'
import { migrate, upgrade } from '../postgres/migrate.ts'

const socketDir = '/var/run/postgresql'
const keysDir = '/run/pg-keys'
const app = 'sispace_app'
const owner = 'sispace_owner'
const prepared = 'SiSpace Next / Compose / PostgreSQL 17 / roles 1'

function requireState(condition: unknown): asserts condition {
  if (!condition) throw Error('数据库配置或状态不符合要求')
}

function url(role: string, password: string, socket: string) {
  requireState(isAbsolute(socket))
  return 'postgresql://' + role + ':' + password + '@localhost/sispace?host=' + encodeURIComponent(socket)
}

function generate(dir: string) {
  const folder = lstatSync(dir)
  requireState(realpathSync(dir) === dir && folder.isDirectory() && folder.uid === process.getuid?.() &&
    (folder.mode & 0o777) === 0o700 && readdirSync(dir).length === 0)
  function save(name: string, value: string) {
    writeFileSync(join(dir, name), value + '\n', {mode: 0o400, flag: 'wx', flush: true})
  }
  for (const name of ['admin','owner','app']) {
    const value = randomBytes(32).toString('hex')
    save(name + '.key', value)
    if (name === 'app') save('app.url', url(app, value, socketDir))
  }
}

function readKey(dir: string, name: string) {
  const file = join(dir, name + '.key')
  const stat = lstatSync(file)
  requireState(realpathSync(file) === file && stat.isFile() && stat.uid === process.getuid?.() &&
    stat.nlink === 1 && (stat.mode & 0o777) === 0o400 && stat.size === 65)
  const raw = readFileSync(file, 'utf8')
  requireState(/^[a-f0-9]{64}\n$/.test(raw))
  return raw.slice(0, -1)
}

// 只发送 PostgreSQL 支持的 SCRAM 校验值，避免将明文口令写入角色 DDL 和数据库语句日志。
function verifier(password: string) {
  const salt = randomBytes(16)
  const iterations = 16384
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256')
  const key = (label: string) => createHmac('sha256', salted).update(label).digest()
  const stored = createHash('sha256').update(key('Client Key')).digest('base64')
  return 'SCRAM-SHA-256$' + iterations + ':' + salt.toString('base64') + '$' + stored + ':' + key('Server Key').toString('base64')
}

async function connect(connectionString: string, use: (client: Client) => Promise<void>) {
  const client = new Client({connectionString, connectionTimeoutMillis: 5000})
  try {
    await client.connect()
    await use(client)
  } finally { await client.end() }
}

async function localOnly(db: Client) {
  const ok = await db.query(`SELECT 1 WHERE current_database()='sispace' AND inet_client_addr() IS NULL
    AND current_setting('server_version_num')::int BETWEEN 170000 AND 179999
    AND current_setting('listen_addresses')='' AND current_setting('password_encryption')='scram-sha-256'`)
  requireState(ok.rowCount === 1)
}

async function provision(db: Client, ownerKey: string, appKey: string) {
  await db.query("BEGIN; SET LOCAL search_path=pg_catalog,pg_temp; SET LOCAL lock_timeout='5s'")
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('sispace-pg-init',0))")
  const empty = await db.query(`SELECT shobj_description(oid,'pg_database') AS label FROM pg_database
    WHERE datname='sispace' AND datdba=current_user::regrole
    AND NOT EXISTS (SELECT FROM pg_hba_file_rules WHERE error IS NOT NULL OR auth_method IS DISTINCT FROM 'scram-sha-256')
    AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname NOT IN ('public','pg_catalog','pg_toast','information_schema'))
    AND NOT EXISTS (SELECT FROM pg_depend WHERE refclassid='pg_namespace'::regclass AND refobjid='public'::regnamespace)`)
  requireState(empty.rowCount === 1)
  // 独立建角色与业务迁移之间意外中断时，允许同一批密钥在已准备的空库继续。绝不修改已有登录口令。
  if (empty.rows[0].label !== prepared) {
    requireState(empty.rows[0].label === null)
    for (const [role, key] of [[owner, ownerKey], [app, appKey]]) {
      await db.query('CREATE ROLE ' + role + ' LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION ' +
        "NOBYPASSRLS PASSWORD '" + verifier(key) + "'")
    }
    await db.query(`REVOKE ALL ON DATABASE sispace FROM PUBLIC;
      REVOKE ALL ON SCHEMA public FROM PUBLIC;
      GRANT CONNECT,CREATE ON DATABASE sispace TO sispace_owner;
      GRANT CONNECT ON DATABASE sispace TO sispace_app;
      COMMENT ON DATABASE sispace IS '${prepared}'`)
  }
  const roles = await db.query(`SELECT FROM pg_authid r WHERE r.rolname IN ('sispace_app','sispace_owner')
    AND r.rolcanlogin AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
    AND r.rolpassword LIKE 'SCRAM-SHA-256$%' AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member=r.oid)`)
  requireState(roles.rowCount === 2)
  await db.query('COMMIT')
}

// 明确禁止无密码回退到 .pgpass。空密码必须遇到 SCRAM，错误口令必须由服务端拒绝。
async function challenge(socket: string) {
  for (const password of ['', randomBytes(32).toString('hex')]) {
    const client = new Client({host: socket, port: 5432, database:'sispace', user:app,
      password: () => password, connectionTimeoutMillis: 5000})
    try {
      let denied = false
      try { await client.connect() }
      catch (err) {
        denied = password ? (err as {code?:string}).code === '28P01'
          : err instanceof Error && /SCRAM.*non-empty string/.test(err.message)
      }
      requireState(denied)
    } finally { await client.end() }
  }
}

export async function pgTask(action: string, dir = keysDir, socket = socketDir) {
  if (action === 'keys') return generate(dir)
  requireState(['init','prepare','upgrade','check'].includes(action) && isAbsolute(socket) &&
    lstatSync(join(socket,'.s.PGSQL.5432')).isSocket())
  const appKey = readKey(dir, 'app')
  const appUrl = url(app, appKey, socket)
  let ownerUrl: string | undefined
  if (action !== 'check') {
    const ownerKey = readKey(dir, 'owner')
    ownerUrl = url(owner, ownerKey, socket)
    requireState(ownerKey !== appKey)
    if (action === 'init' || action === 'prepare') {
      const adminKey = readKey(dir, 'admin')
      requireState(adminKey !== appKey && adminKey !== ownerKey)
      await connect(url('postgres', adminKey, socket), async db => {
        await localOnly(db)
        await provision(db, ownerKey, appKey)
      })
    }
    await connect(ownerUrl, localOnly)
  }
  await connect(appUrl, async db => {
    await localOnly(db)
    const safe = await db.query(`SELECT FROM pg_roles WHERE rolname=current_user AND current_user='sispace_app'
      AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
      AND NOT pg_has_role('sispace_owner','MEMBER')
      AND NOT has_database_privilege(current_database(), 'CREATE,TEMP')`)
    requireState(safe.rowCount === 1)
  })
  await challenge(socket)
  // 恢复到独立的新卷时，pg_restore 自行创建业务对象。此处只预建已验证的角色。
  if (action === 'prepare') return
  if (ownerUrl) {
    if (action === 'init') await migrate(ownerUrl, app)
    else await upgrade(ownerUrl)
  }
  const database = new Database(appUrl)
  try {
    await database.run({tenantId:'startup',userId:'check'}, 'read', async db => {
      await db.query('SELECT FROM sispace.revisions LIMIT 0')
    })
  } finally { await database.close() }
  new PostgresState(appUrl).close()
}

if (import.meta.main) {
  process.umask(0o077)
  try {
    requireState(process.argv.length === 3 && process.getuid?.() === 1000 &&
      !Object.keys(process.env).some(key => key.startsWith('PG')))
    await pgTask(process.argv[2])
    if (process.argv[2] === 'keys') console.log('已生成独立口令与应用连接文件。')
    else if (process.argv[2] === 'prepare') console.log('空库已准备角色，等待受信归档恢复。')
    else console.log('数据库任务与低权限连接检查通过。')
  } catch {
    console.error('数据库任务中止。请检查目录权限、密钥、专用空库或已有工作区标识、认证方式和数据库就绪状态。')
    process.exitCode = 1
  }
}
