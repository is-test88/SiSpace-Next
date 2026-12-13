import { createHash } from 'node:crypto'
import type { PostgresState } from '../postgres/state.ts'
import type { ManagedModel, ModelChoice, ModelPanel } from '../contracts.ts'
import { Problem } from '../platform/validation.ts'

export type Price = { input: number; output: number }
export type Tokens = { input: number; output: number; cached?: boolean }
export type Meter = { sent: boolean; usage?: Tokens }
export type Entry = ModelChoice & {
  protocol: ManagedModel['protocol']
  binding: string
  enabled: boolean
  price?: Price
}
type Override = { enabled: boolean; binding: string; revision: number }
type Settings = { preferred?: string | null; defaultRevision?: number; overrides: Record<string, Override> }
type Totals = Omit<ManagedModel, 'id' | 'name' | 'protocol' | 'enabled'>
const empty: Totals = {
  calls: 0, failures: 0, probes: 0, inputTokens: 0, outputTokens: 0, metered: 0, priced: 0, estimatedCny: 0,
}
const day = 86_400_000
function missing(): never { throw new Problem(404, 'NOT_FOUND', '模型不在本组织的授权范围。') }
function conflict(): never { throw new Problem(409, 'MODEL_CONFLICT', '模型配置已更新，请刷新列表后重试。') }

export function effective(entries: Entry[], initial: string | undefined, state?: Settings) {
  const preferred = state?.preferred === undefined ? initial : state.preferred
  const models = entries.map(item => {
    // An explicit activation never authorizes a replacement provider behind the old alias.
    const change = state && Object.hasOwn(state.overrides, item.id) ? state.overrides[item.id] : undefined
    const enabled = change ? change.enabled && change.binding === item.binding : item.enabled
    return { id: item.id, name: item.name, protocol: item.protocol, enabled }
  })
  const defaultModelId = models.find(m => m.enabled && m.id === preferred)?.id
  return { models, ...(defaultModelId && { defaultModelId }) }
}

// Keep only organization-scoped preferences, operator changes and daily counts.
// No prompts, provider keys, response bodies or individual chat histories here.
export class ModelLedger {
  #db: PostgresState
  #clock: () => number

  constructor(db: PostgresState, clock = Date.now) {
    this.#db = db
    this.#clock = clock
  }

  #read(tenant: string) {
    const row = this.#db.prepare('SELECT version,settings FROM model_policy WHERE tenant=$1')
      .get(tenant) as { version: number; settings: string } | undefined
    const state: Settings = row ? JSON.parse(row.settings) : { overrides: {} }
    return { version: row?.version ?? 0, state }
  }

  settings(tenant: string) { return this.#read(tenant).state }

  #version(tenant: string, entries: Entry[], initial?: string, revision = this.#read(tenant).version) {
    return createHash('sha256').update(JSON.stringify([tenant, entries, initial, revision])).digest('hex')
  }

  view(tenant: string, entries: Entry[], initial?: string) {
    const { version, state } = this.#read(tenant)
    return { ...effective(entries, initial, state), version: this.#version(tenant, entries, initial, version) }
  }

  panel(tenant: string, entries: Entry[], initial?: string): ModelPanel {
    const view = this.view(tenant, entries, initial)
    const today = Math.floor(this.#clock() / day)
    const rows = this.#db.prepare(`SELECT binding, sum(calls) calls, sum(failures) failures, sum(probes) probes,
      sum(input) inputTokens, sum(output) outputTokens, sum(metered) metered, sum(priced) priced,
      sum(cost) estimatedCny FROM model_usage WHERE tenant=$1 AND date BETWEEN $2 AND $3 GROUP BY binding`)
      .all(tenant, today - 29, today) as (Totals & { binding: string })[]
    const stats = new Map(rows.map(({ binding, ...values }) => [binding, values]))
    return { ...view, models: view.models.map((item, index) => ({ ...item, ...(stats.get(entries[index].binding) ?? empty) })) }
  }

  change(tenant: string, operator: string, entries: Entry[], initial: string | undefined,
    id: string, action: string, version: string) {
    if (!['enable', 'disable', 'default'].includes(action)) {
      throw new Problem(400, 'INVALID_REQUEST', '请选择有效操作。')
    }
    return this.#db.write(() => {
      const { state, version: revision } = this.#read(tenant)
      if (version !== this.#version(tenant, entries, initial, revision)) conflict()
      const entry = entries.find(e => e.id === id) ?? missing()
      const current = effective(entries, initial, state)
      const active = current.models.some(m => m.id === id && m.enabled)
      if (action === 'default') {
        if (!active) conflict()
        if (current.defaultModelId === id) conflict()
        state.preferred = id
        state.defaultRevision = revision + 1
      } else {
        if (active === (action === 'enable')) conflict()
        state.overrides[id] = { enabled: !active, binding: entry.binding, revision: revision + 1 }
        if (current.defaultModelId === id) {
          state.preferred = null
          state.defaultRevision = revision + 1
        }
      }
      this.#db.prepare(`INSERT INTO model_policy VALUES ($1,$2,$3) ON CONFLICT(tenant)
        DO UPDATE SET version=excluded.version, settings=excluded.settings`)
        .run(tenant, revision + 1, JSON.stringify(state))
      this.#audit(tenant, operator, id, action)
      return this.panel(tenant, entries, initial)
    })
  }

  #audit(tenant: string, operator: string, id: string, action: string) {
    this.#db.prepare('INSERT INTO model_actions VALUES ($1,$2,$3,$4,$5)').run(tenant, operator, id, action, this.#clock())
  }

  // Reserve before any external work. Never automatically resubmit an ambiguous probe.
  reserve(tenant: string, operator: string, entries: Entry[], initial: string | undefined, id: string,
    version: string, request: string) {
    if (typeof request !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(request)) {
      throw new Problem(400, 'INVALID_REQUEST', '无效的连接测试编号。')
    }
    this.#db.write(() => {
      const view = this.view(tenant, entries, initial)
      if (view.version !== version) conflict()
      if (!view.models.some(m => m.id === id && m.enabled)) missing()
      const now = this.#clock()
      const previous = this.#db.prepare('SELECT 1 FROM model_probes WHERE tenant=$1 AND request=$2').get(tenant, request)
      if (previous) throw new Problem(409, 'PROBE_USED', '此测试已受理，结果不确定时请先核对用量。')
      const recent = this.#db.prepare('SELECT 1 FROM model_probes WHERE tenant=$1 AND model=$2 AND at>$3')
        .get(tenant, id, now - 30_000)
      if (recent) throw new Problem(429, 'PROBE_LIMIT', '此模型刚测试过，请在 30 秒后重试。')
      this.#db.prepare('INSERT INTO model_probes VALUES ($1,$2,$3,$4)').run(tenant, request, id, now)
      this.#audit(tenant, operator, id, 'probe')
    })
  }

  record(tenant: string, entry: Entry, usage: Tokens | undefined, success: boolean, probe: boolean) {
    const price = entry.price
    const known = usage && !usage.cached && price
    const cost = known ? (usage.input * price.input + usage.output * price.output) / 1_000_000 : 0
    this.#db.prepare(`INSERT INTO model_usage VALUES ($1,$2,$3,1,$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT(tenant,date,binding) DO UPDATE SET calls=model_usage.calls+1, failures=model_usage.failures+excluded.failures,
      probes=model_usage.probes+excluded.probes, input=model_usage.input+excluded.input, output=model_usage.output+excluded.output,
      metered=model_usage.metered+excluded.metered, priced=model_usage.priced+excluded.priced, cost=model_usage.cost+excluded.cost`)
      .run(tenant, Math.floor(this.#clock() / day), entry.binding, Number(!success), Number(probe),
        usage?.input ?? 0, usage?.output ?? 0, Number(!!usage), Number(!!known), cost)
  }
}
