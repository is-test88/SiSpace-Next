import { ActionError, type BusinessActions, type Operator, type ReconcileResult } from './business/index.ts'
import { Problem } from './platform/validation.ts'
import type { Directory } from './identity/index.ts'
import type { Actor } from './platform/validation.ts'
import type { WorkspacePort } from './http.ts'

// actor 用于目录，user 包含本目录的组织命名空间，供工作区和模型路由使用。
export type FeatureContext = {
  path: string
  method: string
  body: Record<string, unknown>
  actor: Actor
  user: Actor
  workspace: WorkspacePort
  directory: Directory
  sharingAuthority?: (target: string) => ReturnType<Directory['sharingAuthority']>
  verify: () => void
  authorized: () => boolean
  signal: AbortSignal
}

export type ActionAccess = {
  actions: BusinessActions
  grant: (operator: Readonly<Operator>) => string | null
}
export type ActionCheck = { id: string } & (
  | Omit<Extract<ReconcileResult, {state:'completed'}>, 'receipt'>
  | Extract<ReconcileResult, {state:'review'}>
)

export function actionGrant(access: ActionAccess | undefined, operator: Operator) {
  if (!access?.actions.canReconcile) return null
  try {
    const value = access.grant(operator)
    return typeof value === 'string' && value.trim() && value.length <= 256 ? value : null
  } catch {
    // 入口权限无法核实时隐藏查账，其他流程仍可使用。
    return null
  }
}

export async function checkAction(access: ActionAccess | undefined, operator: Operator,
  body: Record<string, unknown>, verify: () => void): Promise<ActionCheck> {
  const grant = actionGrant(access, operator)
  const denied = new Problem(403, 'FORBIDDEN', '请使用仍有核对权限的原操作者账号。')
  if (!access || !grant) throw denied
  const {id} = body
  if (Object.keys(body).length !== 1 || typeof id !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id))
    throw new Problem(400, 'INVALID_REQUEST', '请填写完整的动作编号。')
  const guard = () => {
    verify()
    if (actionGrant(access, operator) !== grant) throw denied
  }
  try {
    const checked = await access.actions.reconcile(operator, id, guard)
    guard()
    const {state, result, checkedAt} = checked
    return state === 'completed' ? {id, state, result, checkedAt} : {id, state, result, checkedAt, nextStep: checked.nextStep}
  } catch (error) {
    verify()
    if (!(error instanceof ActionError)) throw error
    if (error.code === 'FORBIDDEN') throw denied
    if (error.code === 'NOT_FOUND' || error.code === 'INVALID_STATE')
      throw new Problem(404, 'NOT_FOUND', '请确认是本人的待核或已完成动作，并检查编号。')
    throw new Problem(503, 'UNAVAILABLE', '暂时无法核对，请按原编号联系负责人查账。')
  }
}
