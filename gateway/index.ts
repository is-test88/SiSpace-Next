import { createHash } from 'node:crypto'
import { accessSync, constants, readFileSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { effective, type Entry, type Meter, type ModelLedger, type Price } from './ledger.ts'
import type { Answer, AnswerControl, AnswerInput, ModelChoice, ModelPanel } from '../contracts.ts'
import { Problem } from '../platform/validation.ts'
import { createAnswer } from '../runtime/index.ts'
import { apiTransport, type Destination } from './transport.ts'

type Choice = ModelChoice & Destination & { organizations: '*' | string[]; enabled?: boolean; priceCnyPerMillion?: Price }
type TenantOf = (organization: string) => string
export type ModelCatalog = {
  available(tenant: string): { models: ModelChoice[]; defaultModelId?: string }
  select(tenant: string, modelId?: string): string
  manage?: {
    version(tenant: string): string
    panel(tenant: string): ModelPanel
    change(tenant: string, operator: string, id: string, action: string, version: string): ModelPanel
    probe(tenant: string, operator: string, id: string, version: string, request: string,
      signal: AbortSignal, verify: () => void): Promise<{ totalMs: number; firstTextMs?: number }>
  }
}
type Runtime = { mode: 'offline' | 'dsh'; answer: Answer; catalog?: ModelCatalog }

const invalid = (): never => { throw Error('模型目录配置无效，请检查路由、授权组织和默认模型。') }
const unavailable = (): never => { throw new Problem(409, 'MODEL_UNAVAILABLE', '模型不可用，请联系负责人重新选择已授权的模型。') }
function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,47}$/.test(value)
}
function fields(value: unknown, allowed: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(k => !allowed.includes(k))) invalid()
}

function single(env: NodeJS.ProcessEnv) {
  const messages = env.SISPACE_MESSAGES_URL
  const chat = env.SISPACE_CHAT_COMPLETIONS_URL
  if ((messages === undefined) === (chat === undefined)) invalid()
  const timeout = env.SISPACE_MODEL_TIMEOUT_MS
  return {
    defaultModelId: 'default', models: [{
      id: 'default', name: '默认模型', organizations: '*', endpoint: chat ?? messages,
      protocol: chat === undefined ? 'messages' : 'chat-completions',
      model: env.SISPACE_MODEL, keyFile: env.SISPACE_MODEL_KEY_FILE,
      auth: env.SISPACE_MODEL_AUTH, timeoutMs: timeout === undefined ? 70_000 : Number(timeout),
    }],
  }
}

function config(env: NodeJS.ProcessEnv) {
  if (env.SISPACE_DSH_LAUNCHER !== undefined) throw new Error('请移除外部启动器并配置受管 HTTPS 模型 API。')
  const file = env.SISPACE_MODEL_CATALOG_FILE
  const standalone = [env.SISPACE_MESSAGES_URL, env.SISPACE_CHAT_COMPLETIONS_URL,
    env.SISPACE_MODEL, env.SISPACE_MODEL_KEY_FILE, env.SISPACE_MODEL_AUTH, env.SISPACE_MODEL_TIMEOUT_MS]
    .some(x => x !== undefined)
  if (file === undefined) return standalone ? single(env) : undefined
  if (standalone || !isAbsolute(file)) invalid()
  try {
    const info = statSync(file)
    if (!info.isFile() || info.size > 128 * 1024 || (info.mode & 0o022)) invalid()
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    fields(raw, ['defaultModelId', 'models'])
    return raw
  } catch { return invalid() }
}

// The control plane owns both the route and the credential. Only opaque IDs and
// approved display names cross the browser boundary. All lookups are tenant-scoped.
export function configureModels(env: NodeJS.ProcessEnv, tenantOf: TenantOf = org => org, ledger?: ModelLedger) {
  const source = config(env)
  if (source === undefined) return
  const { defaultModelId, models } = source
  if (!Array.isArray(models) || !models.length || models.length > 128) invalid()
  const routes = new Map<string, {
    entry: Entry; permitted: (tenant: string) => boolean
    run: (input: AnswerInput, control: AnswerControl, meter: Meter) => Promise<{ text: string }>
  }>()
  const names = new Set<string>()
  for (const item of models as Choice[]) {
    fields(item, ['id', 'name', 'organizations', 'protocol', 'endpoint', 'model', 'keyFile', 'auth', 'timeoutMs', 'limitField', 'enabled', 'priceCnyPerMillion', 'includeUsage'])
    const { id, name, organizations, model, endpoint, protocol, timeoutMs = 70_000 } = item
    if (!validId(id) || routes.has(id) || typeof name !== 'string' || !name.trim() ||
        names.has(name.trim()) || name.length > 64 || /[\x00-\x1f\x7f]/.test(name)) invalid()
    if (organizations !== '*' && (!Array.isArray(organizations) || !organizations.length ||
        !organizations.every(x => typeof x === 'string' && /^[a-z0-9_-]{1,48}$/.test(x)))) invalid()
    const { enabled = true, priceCnyPerMillion: price } = item
    if (typeof enabled !== 'boolean') invalid()
    if (price !== undefined) {
      fields(price, ['input', 'output'])
      if (![price.input, price.output].every(n => Number.isFinite(n) && n >= 0 && n <= 1_000_000)) invalid()
    }
    names.add(name.trim())
    const scoped = organizations === '*' ? undefined : new Set(organizations.map(tenantOf))
    const transport = apiTransport({ ...item, timeoutMs })
    // Keep secrets and their rotation out of chat identity. Repointing the same
    // alias to another upstream must never export old conversations to that API.
    // A shared gateway can route identical URLs to different upstream accounts.
    // Treat each credential file as one account, even for identical model names.
    const auth = item.auth ?? (protocol === 'messages' ? 'x-api-key' : 'bearer')
    const binding = createHash('sha256')
      .update(JSON.stringify([id, protocol, endpoint, model, auth, item.keyFile])).digest('hex')
    const entry: Entry = { id, name: name.trim(), protocol, binding, enabled, price }
    routes.set(id, {
      entry, permitted: tenant => !scoped || scoped.has(tenant),
      run(input, control, meter) {
        // A meter belongs to one outbound request only. Never share it across turns.
        const answer = createAnswer({ executable: process.execPath, model, timeoutMs,
          transport: (req, res, text, callbacks) => transport(req, res, text, callbacks, meter) })
        return answer(input, control)
      },
    })
  }
  if (defaultModelId !== undefined && (!validId(defaultModelId) || !routes.has(defaultModelId))) invalid()

  const permitted = (tenant: string) =>
    Array.from(routes.values()).filter(row => row.permitted(tenant)).map(row => row.entry)
  const view = (tenant: string) => effective(permitted(tenant), defaultModelId, ledger?.settings(tenant))
  function resolve(tenant: string, id?: string) {
    const options = view(tenant)
    const selected = id ?? options.defaultModelId
    if (!selected || !options.models.some(m => m.id === selected && m.enabled)) return unavailable()
    return routes.get(selected)!
  }
  const catalog: ModelCatalog = {
    available(tenant) {
      const { models, ...defaults } = view(tenant)
      return { ...defaults, models: models.filter(m => m.enabled).map(({ id, name }) => ({ id, name })) }
    },
    select: (tenant, id) => resolve(tenant, id).entry.id,
  }

  function invoke(input: AnswerInput, control?: AnswerControl, probe = false) {
    if (!control?.tenantId) return unavailable()
    const tenant = control.tenantId
    const route = resolve(tenant, input.employee.modelId)
    const meter: Meter = { sent: false }
    async function run() {
      let success = false
      try {
        const result = await route.run(input, control!, meter)
        success = true
        return result
      } finally {
        if (meter.sent && ledger) {
          try { ledger.record(tenant, route.entry, meter.usage, success, probe) }
          catch { console.warn('模型用量写入失败，统计可能不完整。') }
        }
      }
    }
    return run()
  }

  if (ledger) {
    const version = (tenant: string) => ledger.view(tenant, permitted(tenant), defaultModelId).version
    catalog.manage = {
      version,
      panel: tenant => ledger.panel(tenant, permitted(tenant), defaultModelId),
      change: (tenant, operator, id, action, current) =>
        ledger.change(tenant, operator, permitted(tenant), defaultModelId, id, action, current),
      async probe(tenant, operator, id, current, request, signal, verify) {
        verify()
        ledger.reserve(tenant, operator, permitted(tenant), defaultModelId, id, current, request)
        const started = performance.now()
        let firstTextMs: number | undefined
        function check() {
          verify()
          if (signal.aborted || version(tenant) !== current) unavailable()
        }
        try {
          await invoke({
            employee: { id: 'probe', modelId: id, name: '连接测试', instructions: '只回答指定的短句。' },
            history: [], sources: [], text: '请只回答“连接正常”。',
          }, {
            tenantId: tenant, signal, beforeSend: async () => check(),
            onText: async () => { check(); firstTextMs ??= Math.round(performance.now() - started) },
          }, true)
          check()
          return { totalMs: Math.round(performance.now() - started), firstTextMs }
        } catch {
          check()
          throw new Problem(502, 'PROBE_FAILED', '连接测试失败，请联系部署管理员核对配置和服务状态。')
        }
      },
    }
  }
  const answer: Answer = (input, control) => invoke(input, control)
  answer.binding = (tenant, id) => resolve(tenant, id).entry.binding
  if (ledger) answer.lease = (tenant, id) => {
    const selected = resolve(tenant, id).entry.id
    const state = ledger.settings(tenant)
    return () => {
      const current = ledger.settings(tenant)
      if (state.overrides[selected]?.revision !== current.overrides[selected]?.revision ||
          (!id && current.defaultRevision !== state.defaultRevision)) unavailable()
    }
  }
  return { answer, catalog }
}

export function runtimeFor(env: NodeJS.ProcessEnv, demo = false, tenantOf?: TenantOf, ledger?: ModelLedger): Runtime {
  const configured = demo ? undefined : configureModels(env, tenantOf, ledger)
  if (!configured) {
    const answer = createAnswer()
    answer.binding = (_, modelId) => modelId === undefined ? 'retrieval' : unavailable()
    return { mode: 'offline', answer }
  }
  try {
    accessSync(new URL('../runtime/official/node_modules/@deepseek-ai/dsh-sdk-jsonrpc-server/package.json',
      import.meta.url), constants.R_OK)
  } catch { throw new Error('模型 API 需要已验证的 DSH 运行器，请先运行 npm run dsh:install 和 npm run check:dsh。') }
  return { mode: 'dsh', ...configured }
}
