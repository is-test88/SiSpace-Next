import { accessSync, constants, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'
import { publicOrigin } from '../identity/gateway.ts'
import { configureModels } from '../gateway/index.ts'
import { clients, portNumber } from '../integrations/config.ts'
import { databaseUrl } from '../postgres/config.ts'
import { PostgresState } from '../postgres/state.ts'
import { bundle } from '../assets.ts'

function validate(ok: unknown, item: string): asserts ok {
  if (!ok) throw new Error(item)
}

function secure(path: string, max: number) {
  const s = lstatSync(path)
  validate(isAbsolute(path) && realpathSync(path) === path && s.isFile() && s.nlink === 1 && s.size > 0 &&
    s.size <= max && (s.mode & 0o077) === 0 && s.uid === process.getuid?.(), '配置权限')
  accessSync(path, constants.R_OK)
  return path
}

export function preflight(path: string) {
  validate(process.platform === 'linux' && process.arch === 'x64' && process.versions.node === '24.24.0' &&
    process.getuid?.() !== 0, '运行环境')
  function privatePath(file: string, limit: number) {
    validate(!file.startsWith(process.cwd() + sep), '密钥目录')
    return secure(file, limit)
  }
  const config = JSON.parse(readFileSync(privatePath(path, 64 * 1024), 'utf8')) as Record<string,string>
  const required = ['SISPACE_PUBLIC_ORIGIN', 'SISPACE_OIDC_ISSUER', 'SISPACE_OIDC_CLIENT_ID',
    'SISPACE_OIDC_CLIENT_SECRET', 'SISPACE_DATABASE_URL', 'SISPACE_MODEL_CATALOG_FILE']
  const allowed = new Set([...required, 'SISPACE_RELAY_FILE', 'SISPACE_INTEGRATIONS_FILE', 'SISPACE_INTEGRATIONS_PORT'])
  validate(required.every(k => config[k]) && Object.entries(config).every(([k,v]) =>
    allowed.has(k) && typeof v === 'string' && v.trim() && !/[\x00-\x1f\x7f]/.test(v)), '配置项目')
  const origin = new URL(publicOrigin(config.SISPACE_PUBLIC_ORIGIN))
  const issuer = new URL(config.SISPACE_OIDC_ISSUER)
  validate(!origin.port && origin.hostname.includes('.') && issuer.protocol === 'https:' &&
    !issuer.username && !issuer.password && !/[?#]/.test(config.SISPACE_OIDC_ISSUER), '登录配置')
  databaseUrl(config.SISPACE_DATABASE_URL)
  const catalog = privatePath(config.SISPACE_MODEL_CATALOG_FILE, 128 * 1024)
  const rows = JSON.parse(readFileSync(catalog, 'utf8')).models as {keyFile: string; enabled?: boolean}[]
  validate(rows.some(r => r.enabled !== false), '模型目录')
  for (const row of rows) privatePath(row.keyFile, 8192)
  validate(configureModels(config), '模型接口')
  const ports = new Set([4317])
  if (config.SISPACE_RELAY_FILE) {
    const relay = JSON.parse(readFileSync(privatePath(config.SISPACE_RELAY_FILE, 128 * 1024), 'utf8'))
    privatePath(relay.keyFile, 66)
    validate(Number.isInteger(relay.port) && relay.port !== 4317 && relay.port >= 1024 && relay.port <= 65535, '渠道端口')
    ports.add(relay.port)
  }
  if (config.SISPACE_INTEGRATIONS_FILE || config.SISPACE_INTEGRATIONS_PORT) {
    validate(!ports.has(portNumber(config.SISPACE_INTEGRATIONS_PORT)) &&
      clients(privatePath(config.SISPACE_INTEGRATIONS_FILE, 65536)).length > 0, '开放接口')
  }
  return { ...config, SISPACE_DATABASE_URL: config.SISPACE_DATABASE_URL, SISPACE_PORT: '4317' }
}

if (import.meta.main) {
  const action = process.argv[2]
  const dir = process.env.CREDENTIALS_DIRECTORY
  try {
    validate((action === 'check' || action === 'start' || action === 'container') && process.argv.length === 3 && dir, '参数')
    validate(!Object.keys(process.env).some(k => k.startsWith('SISPACE_') || k === 'NODE_TLS_REJECT_UNAUTHORIZED'
      || k === 'NODE_OPTIONS' || k === 'PGOPTIONS' || k === 'PGSSLMODE'), '环境覆盖')
    const config = preflight(join(dir, 'enterprise.json'))
    validate(bundle().size >= 5, '前端资源')
    if (action === 'check') {
      const state = new PostgresState(config.SISPACE_DATABASE_URL)
      try {
        validate(state.prepare(`SELECT 1 FROM federated f JOIN accounts a USING (tenantId,userId)
          WHERE a.enabled=1 LIMIT 1`).get(), 'PostgreSQL 账号')
      } finally { state.close() }
      console.log('配置、PostgreSQL 账号与前端资源检查通过，未验证身份提供方和模型。')
    } else {
      Object.assign(process.env, config)
      if (action === 'container') process.env.SISPACE_CONTAINER = 'enterprise'
      process.argv.splice(1, process.argv.length - 1, 'server.ts', '--enterprise')
      await import('../server.ts')
    }
  } catch {
    console.error('企业服务检查或启动失败。请核对部署说明中的用户、路径、权限、配置和数据库状态。')
    process.exitCode = 1
  }
}
