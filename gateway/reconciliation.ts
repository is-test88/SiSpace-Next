// F2B 只复算一个合成账期。调用号代表已经确认的业务步骤，账单行属于同一模拟账户。
const scope = { organization: '甲', period: '2026-12', currency: 'CNY' }
const limits = { organization: 100, X: 70, Y: 60, call: 40 }
type Model = 'X' | 'Y'
type Reserve = { kind: 'reserve', model: Model, amount: number, input: string }
type Receipt = { event: string, line: string, amount: number, complete: boolean } & (
  { kind: 'charge' } | { kind: 'refund', original: string }
)
export type Step = typeof scope & { call: string } & (
  Reserve | Receipt | { kind: 'unknown', reason: string } | { kind: 'unsent' }
)

type Call = Reserve & {
  state: 'held' | 'unknown' | 'cancelled' | 'denied' | 'settled'
  charge?: string
  gross: number
  refunded: number
  pending: { original: string, amount: number }[]
  reason: string
}

function cents(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw RangeError('金额或合计必须为非负安全整数分，停止预演')
  return value
}

function balance(calls: Iterable<Call>, limit: number) {
  let held = 0, unknown = 0, gross = 0, refunded = 0
  for (const call of calls) {
    if (call.state === 'held' || call.state === 'unknown') held = cents(held + call.amount)
    if (call.state === 'unknown') unknown = cents(unknown + call.amount)
    gross = cents(gross + call.gross)
    refunded = cents(refunded + call.refunded)
  }
  const available = limit - held - (gross - refunded)
  if (!Number.isSafeInteger(available)) throw RangeError('余额超出安全整数分，停止预演')
  return { held, unknown, gross, refunded, available }
}

export function reconcile(steps: readonly Step[]) {
  const calls = new Map<string, Call>()
  const events = new Map<string, string>()
  const lines = new Map<string, string>()
  const disputes = new Map<string, string>()

  function snapshot() {
    const all = [...calls.values()]
    const model = (name: Model) => balance(all.filter(c => c.model === name), limits[name])
    return { ...balance(all, limits.organization), X: model('X'), Y: model('Y') }
  }

  function dispute(id: string, reason: string) {
    const call = calls.get(id)
    if (call?.state === 'held') {
      call.state = 'unknown'
      call.reason = '凭证争议，保留占用'
    }
    disputes.set(id, id + ' ' + reason + '，停止新增支出，交账务核对')
    return reason
  }

  function reserve(step: Step & Reserve, prior?: Call) {
    const { model, amount, input, call } = step
    if (prior) {
      if (prior.model !== model || prior.input !== input || prior.amount !== amount)
        return '同键内容或目标不同，拒绝变更'
      return '同键查原记录，不重发 · ' + prior.reason
    }
    if ((model !== 'X' && model !== 'Y') || !input.trim()) throw Error('模型或输入标识不完整，停止预演')
    const before = snapshot()
    const denial = disputes.size ? '争议未解决' :
      !amount ? '缺少正数上界' : amount > limits.call ? '超过单笔上限' :
      amount > before.available ? '组织额度不足' : amount > before[model].available ? '模型额度不足' : ''
    const reason = denial ? '拒绝预留 ' + amount + ' · ' + denial : '预留 ' + amount
    calls.set(call, { kind: 'reserve', model, amount, input, state: denial ? 'denied' : 'held',
      gross: 0, refunded: 0, pending: [], reason })
    return reason
  }

  function applyRefund(id: string, call: Call, original: string, amount: number) {
    if (call.charge !== original) return dispute(id, '退款原单不符')
    if (amount > call.gross - call.refunded) return dispute(id, '累计超退，未入账')
    call.refunded += amount
    return '确认退款 ' + amount
  }

  function receipt(step: Step & Receipt, call?: Call) {
    const { event, line, amount, kind, call: id } = step
    // 归属先于入账。即使另一标识缺失、冲突或调用被冻结，也不能让新标识被别笔认领。
    const content = JSON.stringify([id, kind, line, amount, kind === 'refund' ? step.original : null])
    const priorEvent = events.get(event)
    const priorLine = lines.get(line)
    if (event.trim() && !priorEvent) events.set(event, content)
    if (line.trim() && !priorLine) lines.set(line, content)
    if (disputes.has(id)) return '争议待人工核对，保留原记录'
    if (!call) return dispute(id, '找不到原调用')
    if (!event.trim() || !line.trim() || step.complete !== true ||
        (kind === 'refund' && (!step.original.trim() || step.original === line || !amount)))
      return dispute(id, '凭证不完整，保留原账')
    if (priorEvent && priorEvent !== content) return dispute(id, '事件内容冲突')
    if (priorLine && priorLine !== content) return dispute(id, '账单行冲突')
    if (priorLine) return (kind === 'charge' ? '重复账单 ' : '重复退款 ') + amount + '，不再计入'
    if (call.state === 'denied' || call.state === 'cancelled') return dispute(id, '未发调用出现账单')

    if (kind === 'refund') {
      if (!call.charge) {
        call.state = 'unknown'
        call.reason = '退款先到，待配对原扣款，保留占用'
        call.pending.push({ original: step.original, amount })
        return call.reason
      }
      return applyRefund(id, call, step.original, amount)
    }

    if (call.charge) return dispute(id, '同一调用出现第二笔扣款')
    call.charge = line
    call.state = 'settled'
    call.gross = amount
    call.reason = '结算 ' + amount
    if (amount > call.amount) return dispute(id, '实扣超过预留上界')
    call.reason += '，释放 ' + (call.amount - amount)
    for (const refund of call.pending) {
      applyRefund(id, call, refund.original, refund.amount)
      if (disputes.has(id)) break
    }
    if (call.refunded) call.reason += '，配对退款 ' + call.refunded
    call.pending = []
    return call.reason
  }

  function apply(step: Step) {
    if (step.organization !== scope.organization || step.period !== scope.period || step.currency !== scope.currency)
      throw RangeError('组织、账期或币种不符，停止预演')
    if (!step.call.trim()) throw Error('缺少调用号，停止预演')
    if ('amount' in step) cents(step.amount)
    const call = calls.get(step.call)
    if (step.kind === 'charge' || step.kind === 'refund') return receipt(step, call)
    if (disputes.has(step.call)) return '争议待人工核对，保留原记录'
    if (step.kind === 'reserve') return reserve(step, call)
    if (!call) return dispute(step.call, '找不到原调用')
    if (call.state !== 'held') return '保留原记录 · ' + call.reason
    if (step.kind === 'unsent') {
      call.state = 'cancelled'
      call.reason = '确认未发，释放 ' + call.amount
    } else {
      call.state = 'unknown'
      call.reason = step.reason + '，保留占用，按原号查账'
    }
    return call.reason
  }

  return steps.map(step => {
    const reason = apply(step)
    return { call: step.call, model: calls.get(step.call)?.model, reason, ...snapshot(), disputes: [...disputes.values()] }
  })
}

export function example(): Step[] {
  const reserve = (call: string, model: Model, amount: number, input: string): Step =>
    ({ ...scope, call, kind: 'reserve', model, amount, input })
  const b = reserve('B', 'Y', 40, '远程候选')
  const bill = { ...scope, call: 'B', kind: 'charge', amount: 20, event: '2', line: 'B1', complete: true } as const
  const refund = { ...scope, call: 'A', kind: 'refund', original: 'A1', amount: 5, event: '3', line: 'R1', complete: true } as const
  return [
    reserve('A', 'X', 40, '对话'),
    { ...scope, call: 'A', kind: 'charge', amount: 30, event: '1', line: 'A1', complete: true },
    b, { ...scope, call: 'B', kind: 'unknown', reason: '缓存命中，无适用价，账单待核' },
    reserve('C', 'X', 30, '试跑'), reserve('D', 'Y', 20, '探测'),
    { ...scope, call: 'C', kind: 'unsent' }, reserve('D2', 'Y', 20, '另行确认探测'),
    { ...scope, call: 'D2', kind: 'unknown', reason: '已发后取消，无用量和账单' },
    b, bill, bill, refund, refund
  ]
}

if (import.meta.main) {
  const rows = reconcile(example())
  console.log('合成预演 · 甲组织 · 2026-12 · 人民币分 · 限额 100，X 70，Y 60，单笔 40')
  console.log('序号 调用 模型 占用 其中待核 毛额 退款 可用 X可用 Y可用 变动依据')
  rows.forEach((r, i) => console.log(i + 1, r.call, r.model, r.held, r.unknown, r.gross, r.refunded,
    r.available, r.X.available, r.Y.available, r.reason, r.disputes.join('、')))
  const last = rows.at(-1)!
  console.log('已知净扣', last.gross - last.refunded, '分，D2 仍待核', last.unknown, '分，全部实际费用未知。')
}
