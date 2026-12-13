import type { DateChange } from '../contracts.ts'
import { isDate } from '../knowledge/policy.ts'

export type Actor = { tenantId: string; userId: string }

export class Problem extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'Problem'
    this.status = status
    this.code = code
  }
}

export function validDateChange(value: unknown): value is DateChange {
  if (!value || typeof value !== 'object' || !('original' in value) || !('current' in value)) return false
  return Object.keys(value).length === 2 && isDate(value.original) && isDate(value.current) && value.original < value.current
}

export class ConsultationDateChanged extends Problem {
  readonly dateChange: DateChange
  constructor(original: string, current: string) {
    super(409, 'CONTEXT_CHANGED', '咨询依据已变化，请重新提问。')
    this.dateChange = {original, current}
  }
}

function valid(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() &&
    !value.includes('\0') && value.trim().length > 0
}

// 身份只来自调用方的可信认证上下文。保留原值，避免规范化后两个主体误共享数据。
export function principal(actor: Actor): Actor {
  if (!valid(actor?.tenantId) || !valid(actor?.userId)) {
    throw new Problem(401, 'UNAUTHENTICATED', '请先登录。')
  }
  return { tenantId: actor.tenantId, userId: actor.userId }
}

export function field(value: unknown, label: string, max: number): string {
  if (!valid(value) || value.trim().length > max) {
    throw new Problem(400, 'INVALID_INPUT', `${label}不能为空，长度不能超过 ${max} 个字符。`)
  }
  return value.trim()
}

export function missing(): never {
  throw new Problem(404, 'NOT_FOUND', '未找到该资源。')
}

export function resourceId(value: unknown): string {
  if (!valid(value)) missing()
  return value
}
