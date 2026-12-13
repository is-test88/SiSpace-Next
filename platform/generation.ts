import type { Answer, AnswerControl, AnswerInput } from '../contracts.ts'
import { modelBinding, modelChanged } from './models.ts'
import { field, Problem } from './validation.ts'

export const timedOut = () => new Problem(504, 'ANSWER_TIMEOUT', '回答超时，请重新提问。')
const cancelled = () => new Problem(409, 'CANCELLED', '已停止生成。')
const failed = () => new Problem(502, 'ANSWER_FAILED', '暂时无法生成回答，请重新提问。')

// 数据库负责核验资料，平台负责交付边界。
export class Generation {
  #shutdown: AbortSignal
  #tenantId: string
  #lease?: () => void
  #authorized?: () => boolean
  #control?: AnswerControl

  constructor(shutdown: AbortSignal, tenantId: string, authorized?: () => boolean, control?: AnswerControl) {
    this.#shutdown = shutdown
    this.#tenantId = tenantId
    this.#authorized = authorized
    this.#control = control && { signal: control.signal, onText: control.onText }
  }

  check() {
    if (this.#shutdown.aborted) throw new Problem(503, 'CLOSED', '服务已关闭，请重新提问。')
    if (this.#control?.signal.aborted) throw cancelled()
    if (this.#authorized && this.#authorized() !== true) {
      throw new Problem(401, 'UNAUTHENTICATED', '登录已失效，请重新登录。')
    }
    this.#lease?.()
  }

  async run(answer: Answer, plan: { input: AnswerInput; deadline: number; modelBinding: string | null },
    verifyContext: () => void | Promise<void>): Promise<string> {
    this.check()
    this.#lease = answer.lease?.(this.#tenantId, plan.input.employee.modelId)
    const verifyRoute = () => {
      if (modelBinding(answer, this.#tenantId, plan.input.employee.modelId) !== plan.modelBinding) modelChanged()
    }
    verifyRoute()
    const halt = new AbortController()
    const signals = [this.#shutdown, halt.signal]
    if (this.#control) signals.push(this.#control.signal)
    const signal = AbortSignal.any(signals)
    const stopped = Promise.withResolvers<never>()
    const interrupt = () => stopped.reject()
    const timer = setTimeout(() => halt.abort(timedOut()), Math.max(0, plan.deadline - Date.now()))
    signal.addEventListener('abort', interrupt, { once: true })
    let finished = false
    const check = () => {
      this.check()
      if (finished) throw cancelled()
      if (halt.signal.aborted) throw halt.signal.reason
      if (Date.now() >= plan.deadline) throw timedOut()
    }

    const authorize = async () => {
      try {
        check()
        const transaction = verifyContext()
        if (transaction) await transaction
        check()
        verifyRoute()
      } catch (error) {
        // 运行器即使吞掉或包装异常，原始权限错误也已独立保存，并触发中止。
        halt.abort(error instanceof Problem ? error : failed())
        throw halt.signal.reason
      }
    }
    const send = this.#control?.onText
    const onText = send && (async (delta: string) => {
      await authorize()
      check()
      // 数据库事务已结束，慢客户端不会持有授权或会话锁。
      try { await send(delta) }
      catch {
        halt.abort(failed())
        throw halt.signal.reason
      }
    })

    try {
      // 先接收停止事件，运行器即使无视 signal 或永不返回也能释放请求。
      const invoke = async () => answer(plan.input, {
        signal, onText, beforeSend: authorize, tenantId: this.#tenantId,
      })
      const result = await Promise.race([stopped.promise, invoke()]).catch(() => {
        check()
        throw failed()
      })
      check()
      verifyRoute()
      try { return field(result?.text, '回答', 12_000) }
      catch { throw failed() }
    } finally {
      finished = true
      clearTimeout(timer)
      signal.removeEventListener('abort', interrupt)
    }
  }
}
