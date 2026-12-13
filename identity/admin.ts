import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Directory } from './index.ts'
import { databaseFile, databaseUrl } from '../postgres/config.ts'
import type { PostgresState } from '../postgres/state.ts'
import type { Actor } from '../platform/validation.ts'

const [command, tenantId, userId, name, ...rest] = process.argv.slice(2)
const role = /^(?:sso-)?(models|workflows)-(grant|revoke)$/.exec(command)
const preview = command === 'disable-preview' || command === 'sso-disable-preview'
const identifier = /^[a-z0-9_-]{1,48}$/
if (!tenantId || !userId || !role && !preview && !['create', 'rotate', 'disable', 'sso-create', 'sso-disable'].includes(command) ||
    (preview && (!identifier.test(tenantId) || !identifier.test(userId))) ||
    (command.endsWith('create') ? !name : name !== undefined) || rest.length) {
  console.error('用法  node identity/admin.ts create <组织> <账号> <显示名>')
  console.error('      node identity/admin.ts disable-preview <组织> <账号>  停用前只读核查本机账号的待接手责任')
  console.error('      node identity/admin.ts sso-disable-preview <组织> <账号>  停用前只读核查企业账号的待接手责任')
  console.error('      node identity/admin.ts rotate|disable <组织> <账号>')
  console.error('      node identity/admin.ts sso-create <组织> <账号> <显示名>  从标准输入读取 sub')
  console.error('      node identity/admin.ts sso-disable <组织> <账号>')
  console.error('      node identity/admin.ts [sso-]models-grant|[sso-]models-revoke <组织> <账号>')
  console.error('      node identity/admin.ts [sso-]workflows-grant|[sso-]workflows-revoke <组织> <账号>')
  process.exit(2)
}

class PreviewConflict extends Error {}

function accountStamp(db: PostgresState, actor: Actor, enterprise: boolean) {
  const row = db.prepare(`SELECT a.enabled, a.version, realm.namespace, a.verifier<>'' AS has_password,
    EXISTS(SELECT FROM federated f WHERE f.tenantId=a.tenantId AND f.userId=a.userId) AS has_federated_binding
    FROM accounts a CROSS JOIN realm WHERE a.tenantId=$1 AND a.userId=$2 AND realm.id=1`)
    .get(actor.tenantId, actor.userId)
  if (!row || row.enabled !== 1 || row.has_password !== !enterprise || row.has_federated_binding !== enterprise ||
      typeof row.version !== 'number' || row.version < 1 ||
      typeof row.namespace !== 'string' || !/^[a-f0-9]{64}$/.test(row.namespace)) return
  return { version: row.version, namespace: row.namespace }
}

function disablePreview(db: PostgresState, actor: Actor, enterprise: boolean) {
  const result = db.read(() => {
    const stamp = accountStamp(db, actor, enterprise)
    if (!stamp) throw new PreviewConflict('无法确认有效账号。请核对组织、账号、账号类型及启用状态。')
    const subject = new Directory(db).subject(actor)
    let incomplete = false
    function count(target: Actor, sql: string, label: string, unit: string, followup: string) {
      // 查询失败会中止 PostgreSQL 事务。退回保存点后，其余项目仍在同一个只读快照核对。
      db.prepare('SAVEPOINT preview_item').run()
      let value
      try {
        value = db.prepare(sql).get(target.tenantId, target.userId)?.n
      } catch {
        db.prepare('ROLLBACK TO SAVEPOINT preview_item').run()
      }
      db.prepare('RELEASE SAVEPOINT preview_item').run()
      if (typeof value !== 'number') {
        incomplete = true
        return `${label}  待核（本项查询失败，可重试）  ${followup}`
      }
      return `${label}  ${value} ${unit}${value ? `  ${followup}` : ''}`
    }
    const workflow = count(actor, `SELECT count(*) AS n FROM workflow_cases
      WHERE org=$1 AND reviewer=$2 AND state IN ('pending','working')`,
    '待复核流程', '件', '请流程申请人在流程工作台核对原申请并改派复核人。')
    const schedules = count(actor, `SELECT count(*) AS n FROM schedules
      WHERE tenantId=$1 AND userId=$2 AND nextAt IS NOT NULL`,
    '已启用排程', '条', '请排程负责人核对任务和历史回执，由获授权的接手人安排后续执行。')
    const access = count(subject, `SELECT count(*) AS n FROM plaza_requests r JOIN plaza p ON p.id=r.listingId
      WHERE p.tenant=$1 AND p.owner=$2 AND r.state IN ('pending','review')`,
    '待处理的广场访问申请', '件', '请广场运营核对当前访问授权和待处理申请。')
    const consultations = count(subject, `SELECT count(*) AS n FROM consultations c
      WHERE c.tenant=$1 AND c.creator=$2 AND EXISTS (SELECT FROM consultation_items i
        WHERE i.runId=c.id AND (i.status IN ('waiting','review') OR (i.status='ready' AND i.thread IS NULL)))`,
    '待确认结果的协作', '次', '请协作负责人按原记录核对结果，再决定是否需要后续处理。')
    return { stamp, incomplete, lines: [
      '自有数字员工  待核（缺少授权摘要）  请工作区负责人从授权清册核对现归属和接手资格。',
      '知识整份数与发布状态  待核（缺少授权摘要）  请知识负责人核对整份资料及当前发布版本。',
      workflow, schedules, access, consultations,
      '服务授权  待核（缺少运维摘要）  请接入管理员核对渠道中继和开放接口的绑定及撤权范围。',
    ] }
  })
  // 离开汇总快照后再读当前目录。停用、权限代次变化或目录重建时整份结果作废。
  const latest = accountStamp(db, actor, enterprise)
  if (!latest || latest.version !== result.stamp.version || latest.namespace !== result.stamp.namespace) {
    throw new PreviewConflict('账号或目录已变化，核查结果已丢弃。请确认当前状态后重新核查。')
  }
  console.log([
    `停用前责任核查  ${actor.tenantId} / ${actor.userId}（${enterprise ? '企业' : '本机'}账号，已启用）`,
    ...result.lines,
    `本次为只读核查。请按上方待核项继续确认。紧急停用可直接执行 ${enterprise ? 'sso-disable' : 'disable'}。`,
  ].join('\n'))
  if (result.incomplete) process.exitCode = 1
}

process.umask(0o077)
const purpose = command.startsWith('sso-') ? 'enterprise' : 'directory'
const configDir = process.env.CREDENTIALS_DIRECTORY
const file = process.env.SISPACE_DATABASE_URL_FILE
const useConfig = purpose === 'enterprise' && configDir && !process.env.SISPACE_DATABASE_URL
const actor = { tenantId, userId }
let storage: PostgresState | undefined
try {
  const config = useConfig ? JSON.parse(readFileSync(join(configDir, 'enterprise.json'), 'utf8')) : undefined
  const connection = file ? databaseFile(file) : databaseUrl(process.env.SISPACE_DATABASE_URL ?? config?.SISPACE_DATABASE_URL)
  storage = new (await import('../postgres/state.ts')).PostgresState(connection)
  if (preview) disablePreview(storage, actor, purpose === 'enterprise')
  else {
    const directory = new Directory(storage)
    await manageAccount(directory, config?.SISPACE_OIDC_ISSUER)
  }
} catch (error) {
  console.error(preview && !(error instanceof PreviewConflict)
    ? '无法完成责任核查。请核对账号运维连接后重试。'
    : error instanceof Error ? error.message : '账号操作失败')
  process.exitCode = 1
} finally { storage?.close() }

async function manageAccount(directory: Directory, configuredIssuer?: string) {
  if (role) {
    if (role[1] === 'workflows') directory.workflows.setAdmin(actor, role[2] === 'grant')
    else directory.setModelAdmin(actor, role[2] === 'grant')
    console.log((role[1] === 'workflows' ? '流程' : '模型') + '管理权限已设置。权限变动后请重新登录。')
  } else if (command === 'sso-create') {
    const issuer = process.env.SISPACE_OIDC_ISSUER ?? configuredIssuer
    if (!issuer) throw new Error('须提供企业签发者 SISPACE_OIDC_ISSUER。')
    if (process.stdin.isTTY) throw new Error('请用管道从受保护的来源提供一行 sub。')
    const subject = readFileSync(0, 'utf8').replace(/\r?\n$/, '')
    directory.provisionFederated(actor, name!, issuer, subject)
    console.log('企业账号已绑定。')
  } else if (command.endsWith('disable')) {
    directory.disable(actor)
    console.log('账号已停用，登录会话已失效。')
  } else {
    const secret = await directory.provision(actor, name)
    console.log('请妥善保管本次生成的密码，只显示一次。')
    console.log(secret)
  }
}
