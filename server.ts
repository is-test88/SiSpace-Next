import { lanRetrieval } from './platform/retrieval.ts'
import { createApp } from './http.ts'
import { lanOrigin, publicOrigin, type Enterprise } from './identity/gateway.ts'
import { Directory } from './identity/index.ts'
import { examples, localActor } from './local.ts'
import { PgWorkspace } from './postgres/index.ts'
import { PostgresState } from './postgres/state.ts'
import { databaseFile, databaseUrl } from './postgres/config.ts'
import { runtimeFor } from './gateway/index.ts'

process.umask(0o077)
const flag = process.argv[2]
if ((flag && flag !== '--team' && flag !== '--demo' && flag !== '--enterprise') || process.argv.length > 3) {
  throw new Error('使用 npm start、npm run team、npm run enterprise 或 npm run team:demo。')
}
const demo = flag === '--demo'
const enterprise = flag === '--enterprise'
const team = demo || enterprise || flag === '--team'
const container = process.env.SISPACE_CONTAINER
const lan = flag === '--team' && container === 'lan'
if (container !== undefined && !(enterprise && container === 'enterprise' || demo && container === 'demo' || lan))
  throw new Error('容器入口与运行模式不匹配。')
const lanSite = lan ? lanOrigin(process.env.SISPACE_LAN_ORIGIN) : undefined
if (lan) {
  const allowed = ['SISPACE_CONTAINER', 'SISPACE_LAN_ORIGIN', 'SISPACE_DATABASE_URL_FILE', 'SISPACE_PORT']
  if (!process.env.SISPACE_DATABASE_URL_FILE || Object.keys(process.env).some(key => key.startsWith('SISPACE_') && !allowed.includes(key)))
    throw new Error('局域网入口需要 PostgreSQL 凭据文件。')
  const catalog = join(dirname(process.env.SISPACE_DATABASE_URL_FILE), 'models.json')
  if (existsSync(catalog)) process.env.SISPACE_MODEL_CATALOG_FILE = catalog
} else if (process.env.SISPACE_LAN_ORIGIN !== undefined) {
  throw new Error('SISPACE_LAN_ORIGIN 仅用于局域网团队容器。')
}
if (!enterprise && ['SISPACE_RELAY_FILE','SISPACE_INTEGRATIONS_FILE','SISPACE_INTEGRATIONS_PORT'].some(k => process.env[k] !== undefined)) {
  throw new Error('渠道中继与开放接口只能在企业模式启用。')
}
let sso: Enterprise | undefined
let scope = ''
if (enterprise) {
  const required = (key: string) => {
    const value = process.env[key]
    if (!value?.trim()) throw new Error('企业模式需要 ' + key)
    return value
  }
  const origin = publicOrigin(required('SISPACE_PUBLIC_ORIGIN'))
  const issuer = required('SISPACE_OIDC_ISSUER')
  const clientId = required('SISPACE_OIDC_CLIENT_ID')
  const clientSecret = required('SISPACE_OIDC_CLIENT_SECRET')
  required('SISPACE_DATABASE_URL')
  const { OidcBroker } = await import('./identity/oidc.ts')
  const broker = new OidcBroker({ issuer, clientId, clientSecret, redirectUri: origin + '/auth/callback' })
  sso = { origin, issuer, broker }
  scope = JSON.stringify([issuer, clientId, origin])
} else if (!demo && Object.keys(process.env).some(k => k.startsWith('SISPACE_OIDC_') || k === 'SISPACE_PUBLIC_ORIGIN')) {
  throw new Error('检测到企业登录配置，请使用 npm run enterprise。')
}
// A tab showing retrieval-only mode must never submit to a restarted API-enabled server.
if (team && !enterprise) {
  const usesApi = !demo && (process.env.SISPACE_MODEL_CATALOG_FILE !== undefined ||
    process.env.SISPACE_CHAT_COMPLETIONS_URL !== undefined || process.env.SISPACE_MESSAGES_URL !== undefined)
  const context = usesApi ? 'team:api' : 'team:retrieval'
  scope = lanSite ? 'lan:' + lanSite.origin + ':' + context : context
}
const port = Number(process.env.SISPACE_PORT ?? '4317')
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('无效的 SISPACE_PORT')
const configuredConnection = demo ? undefined : lan
  ? databaseFile(process.env.SISPACE_DATABASE_URL_FILE!)
  : process.env.SISPACE_DATABASE_URL
if (team && !demo ? !configuredConnection?.trim() : configuredConnection !== undefined) {
  throw new Error('持久团队模式需要 PostgreSQL，临时体验只使用全新 PostgreSQL。')
}
if (enterprise) {
  if (!process.env.SISPACE_MODEL_CATALOG_FILE && !process.env.SISPACE_MESSAGES_URL && !process.env.SISPACE_CHAT_COMPLETIONS_URL)
    throw new Error('企业模式需要配置远程模型 API。')
}
const temporary = team && !demo ? undefined : await (await import('./postgres/temporary.ts')).temporaryWorkspace()
const connection = temporary?.connection ?? databaseUrl(configuredConnection)
const newState = () => new PostgresState(connection)
const state = team ? newState() : undefined
function platform() {
  try {
    if (enterprise && !state?.prepare(`SELECT 1 FROM federated f JOIN accounts a USING (tenantId,userId)
      WHERE a.enabled=1 LIMIT 1`).get()) throw Error('企业模式需要预登记的 PostgreSQL 账号。')
    const directory = state ? new Directory(state, Date.now, scope) : undefined
    const runtime = runtimeFor(process.env, demo, organization =>
      directory?.tenant(organization) ?? organization, directory?.models)
    if (enterprise && !runtime.catalog) throw Error('企业模式需要配置远程模型 API。')
    return { directory, ...runtime }
  } catch (error) {
    state?.close()
    throw error
  }
}
const { directory, answer, mode, catalog } = platform()

async function open(): Promise<PgWorkspace> {
  const retrieval = lan && directory && catalog && mode === 'dsh'
    ? lanRetrieval(process.env.SISPACE_DATABASE_URL_FILE!, org=>directory.tenant(org)) : undefined
  const pg = new PgWorkspace(connection, answer, undefined, retrieval)
  try {
    if (directory) await pg.revision(directory.subject({ tenantId: 'startup', userId: 'check' }))
    else {
      if (!temporary) throw Error('示例只允许在新建临时库中准备。')
      await pg.seed(localActor, examples)
    }
    return pg
  } catch {
    await pg.close()
    throw new Error('PostgreSQL 初始化失败，请检查连接、应用角色及数据库迁移。')
  }
}

const workspace = await open().catch(error => { directory?.close(); throw error })
const logins: string[] = []
if (demo && directory) {
  for (const [org, userId, name] of [
    ['north', 'owner', '顾问负责人'], ['north', 'lin', '林同事'],
    ['north', 'zhou', '周同事'], ['south', 'lin', '另一组织的林同事'],
  ]) {
    const actor = { tenantId: org, userId }
    const password = await directory.provision(actor, name)
    logins.push([org, userId, name, password].join('  '))
  }
  directory.workflows.setAdmin({tenantId: 'north', userId: 'owner'}, true)
  const subject = (userId: string) => directory.subject({ tenantId: 'north', userId })
  if (!temporary) throw Error('示例只允许在新建临时库中准备。')
  await workspace.seed(subject('owner'),examples)
  const [first]=await workspace.employees(subject('owner'))
  for (const member of ['lin', 'zhou']) await workspace.shareEmployee(subject('owner'),first.id,subject(member))
}

type Auxiliary = { ready: Promise<void>; close(): void | Promise<void> }
const services: Auxiliary[] = []
async function stopAuxiliary() {
  const results = await Promise.allSettled(services.splice(0).map(async service => service.close()))
  if (results.some(r => r.status === 'rejected')) console.error('关闭扩展服务时发生错误，请核对未完成记录。')
}
if (enterprise && directory) {
  try {
    if (process.env.SISPACE_RELAY_FILE !== undefined) {
      const { relayFrom } = await import('./channels/relay.ts')
      const relay = relayFrom(process.env, directory, workspace, newState)
      if (!relay) throw new Error('渠道中继配置无效')
      services.push(relay)
      await relay.ready
    }
    if (process.env.SISPACE_INTEGRATIONS_FILE !== undefined || process.env.SISPACE_INTEGRATIONS_PORT !== undefined) {
      const { integrationsFrom } = await import('./integrations/index.ts')
      const api = integrationsFrom(process.env, directory, workspace, newState)
      if (!api) throw new Error('开放接口配置无效')
      services.push(api)
      await api.ready
    }
  } catch {
    await stopAuxiliary()
    await workspace.close()
    directory.close()
    throw new Error('企业扩展服务启动失败，请检查中继和开放接口的配置、授权及监听端口。')
  }
}
const lifetime = new AbortController()
const polls = new Set<Promise<void>>()
let unhealthy = false
function poll() {
  if (!directory || lifetime.signal.aborted) return
  // 认领事务计算剩余并发名额。慢任务不阻塞下一轮，关停时等待全部轮次退出。
  const batch = directory.schedules.tick(directory, workspace, lifetime.signal)
    .then(() => { unhealthy = false })
    .catch(() => { unhealthy = true; console.error('定时任务巡检失败，请检查数据库和任务记录。') })
    .finally(() => { polls.delete(batch) })
  polls.add(batch)
}
const timer = directory ? setInterval(poll, 10_000) : undefined
timer?.unref()
const server = createApp(workspace, mode, directory, sso, catalog, () => !unhealthy && !lifetime.signal.aborted, lanSite)
server.listen(port, container ? '0.0.0.0' : '127.0.0.1', () => {
  poll()
  const label = enterprise ? '企业登录 · 仅供受信反向代理' : demo ? '临时团队演示' : lan ? '局域网团队' : team ? '本机团队' : '本机单用户开发版'
  console.log('SiSpace · ' + label + '  ' + (lanSite?.origin ?? 'http://127.0.0.1:' + port))
  if (demo) {
    console.log('下列演示账号仅本次进程有效，关闭即清空。请勿保存或分享终端输出。')
    console.log('组织  账号  身份  随机密码')
    for (const login of logins) console.log(login)
    logins.length = 0
  }
})
function close() {
  if (lifetime.signal.aborted) return
  lifetime.abort()
  clearInterval(timer)
  const draining = Promise.all([...polls, stopAuxiliary()])
  server.close(async () => {
    await draining
    await workspace.close()
    directory?.close()
    temporary?.close()
  })
}
temporary?.detach()
process.once('SIGTERM', close)
process.once('SIGINT', close)
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
