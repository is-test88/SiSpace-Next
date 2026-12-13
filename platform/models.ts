import { createHash } from 'node:crypto'
import type { Answer, Employee } from '../contracts.ts'
import { field, Problem } from './validation.ts'

export type Profile = Pick<Employee, 'name' | 'instructions' | 'modelId' | 'welcome' | 'starters'>

export function modelRef(value: unknown): Pick<Employee, 'modelId'> {
  if (value === undefined) return {}
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_-]{0,47}$/.test(value)) {
    throw new Problem(400, 'INVALID_INPUT', '模型标识无效，请重新选择。')
  }
  return { modelId: value }
}

// 开场白与快捷问题仅用于展示，授权成员可见。省略保留原配置，空串或空数组清除。
export function greeting(welcome?: string, starters?: string[]): Pick<Employee, 'welcome' | 'starters'> {
  return { ...(welcome && { welcome }), ...(starters?.length && { starters }) }
}

export function details(input: Profile) {
  if (input?.starters !== undefined && (!Array.isArray(input.starters) || input.starters.length > 4)) {
    throw new Problem(400, 'INVALID_INPUT', '最多设置 4 个快捷问题。')
  }
  const starters = input?.starters === undefined ? undefined :
    Array.from(input.starters, text => field(text, '快捷问题', 80))
  if (starters && new Set(starters).size !== starters.length) {
    throw new Problem(400, 'INVALID_INPUT', '快捷问题有重复，请保留一条。')
  }
  return {
    name: field(input?.name, '员工名称', 64),
    instructions: field(input?.instructions, '工作说明', 4000),
    welcome: input.welcome === undefined || input.welcome === '' ? input.welcome : field(input.welcome, '开场白', 500),
    starters,
    ...modelRef(input.modelId),
  }
}

// 在读取历史前校验租户可用的 API。相同别名改指其他端点或模型也须另开会话。
export function modelBinding(answer: Answer, tenantId: string, modelId?: string): string | null {
  if (!answer.binding && modelId === undefined) return null
  const route = answer.binding?.(tenantId, modelId)
  if (answer.binding && (typeof route !== 'string' || !route)) {
    throw new Problem(409, 'MODEL_UNAVAILABLE', '模型不可用，请联系负责人。')
  }
  // 解析后的路由已包含实际别名。仅把隐式默认值写回员工资料，不应打断正在使用这个模型的对话。
  const identity = answer.binding ? [tenantId, 'route', route] : [tenantId, 'alias', modelId]
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex')
}

export function modelChanged(): never {
  throw new Problem(409, 'MODEL_CHANGED', '数字员工的模型已变更，请新建会话。')
}
