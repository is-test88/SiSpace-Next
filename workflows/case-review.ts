// V2E 只复算蓝盒虚构样例。没有输入解析、持久化或业务授权能力。
type Case = 'I7' | 'E7'
type Source = Case | '清单' | '交接单' | '制度' | '模板' | '流程'
type Permit = '允许' | '撤回' | '未知' | '过期'
type RecordVersion = {
  version: number
  grant: number
  use: Permit
  reviewer: Permit
  download: Permit
  checked: boolean
}

const examples = {
  I7: { origin: '内部 · 蓝盒组 I7', passage: '第 2 段', batches: 1, excerpt: '同日一次交付' },
  E7: { origin: '外部 · 纸星社 E7', passage: '第 4 段', batches: 2, excerpt: '分两批均分交付' },
} as const
const cases: Case[] = ['I7', 'E7']
const common: Source[] = ['清单', '交接单', '制度', '模板', '流程']
const form = '蓝盒演练 · 甲盒与乙盒 · 拟于 2031-04-08 交接'

// 经办人预先写好的不同选择。数字和批次须另与本次凭据核对。
const proposals = {
  一次十二: { total: 12, batches: 1, text: '一次交接 12 枚' },
  两批均分: { total: 12, batches: 2, text: '两批交接，每批 6 枚' },
  一次十五: { total: 15, batches: 1, text: '一次交接 15 枚' },
} as const
type Proposal = keyof typeof proposals
export type Exercise = {
  list: 'M1' | 'M2' | null
  receipt: 'R1' | 'R2' | null
  resolved: boolean
  records: Record<Source, RecordVersion>
}

export function blueBox(): Exercise {
  const permit = (version = 1): RecordVersion =>
    ({ version, grant: 1, use: '允许', reviewer: '允许', download: '允许', checked: true })
  return {
    list: 'M1', receipt: 'R1', resolved: true,
    records: { 清单: permit(), 交接单: permit(), 制度: permit(), 模板: permit(),
      流程: permit(), I7: permit(), E7: permit(2) },
  }
}

// 每次授权变动都产生新代次，即使恢复为相同许可。
export function changePermit(input: Exercise, source: Source, use: Permit): Exercise {
  const old = input.records[source]
  return { ...input, records: { ...input.records, [source]: { ...old, use, grant: old.grant + 1 } } }
}

function readable(record: RecordVersion) {
  return record?.use === '允许' && record.checked === true &&
    Number.isSafeInteger(record.version) && record.version > 0 &&
    Number.isSafeInteger(record.grant) && record.grant > 0
}

export function compare(input: Exercise) {
  const { records } = input
  const boxes = input.list === 'M1' ? 4 : input.list === 'M2' ? 5 : null
  const batches = input.receipt === 'R1' ? 1 : input.receipt === 'R2' ? 2 : null
  const questions: string[] = []
  if (!common.every(key => readable(records[key])) || input.resolved !== true) {
    return { questions: ['依据、许可或适用规则未确认，请交负责人核实'], rows: [], facts: null }
  }
  if (!boxes) questions.push('请经办人提供确认箱数和每箱数量的清单')
  if (!batches) questions.push('请经办人提供确认一次或分批的交接单')
  const total = boxes && boxes * 3
  if (total !== null && batches === 2 && total % batches !== 0) {
    questions.push(`${input.list} 的 ${total} 枚无法按 ${input.receipt} 要求整枚均分为两批，请经办人核对清单数量或交接单的批次安排`)
  }
  const facts = {
    total, batches,
    quantity: boxes ? `${input.list} 第 2 行 · ${boxes} × 3 = ${total} 枚` : '数量未知',
    delivery: batches ? `${input.receipt} 第 1 行 · ${batches === 1 ? '当天一次交齐' : '两批均分'}` : '批次未知',
    rule: `制度 S${records.制度.version} 第 3 条 · 列明总数和批次`,
    template: `获准模板 T${records.模板.version}`,
  }
  const rows = cases.filter(id => readable(records[id])).map(id => {
    const item = examples[id]
    const matches = item.batches === batches
    return {
      id, citation: `${item.origin} v${records[id].version} ${item.passage}`,
      excerpt: item.excerpt,
      result: !batches ? '待补问' : !matches ? '不适用，本次批次不同' : questions.length ? '待补问' : '相符',
    }
  })
  return { facts, questions, rows }
}

type Choice = { id: Case, proposal: Proposal, binding: string }
function binding(input: Exercise, id: Case) {
  return JSON.stringify([input.list, input.receipt, ...[...common, id].map(key => {
    const record = input.records[key]
    return [key, record.version, record.grant]
  })])
}

export function select(input: Exercise, id: Case, proposal: Proposal): Choice | null {
  const { facts, questions, rows } = compare(input)
  if (!facts || questions.length || !rows.some(row => row.id === id && row.result === '相符')) return null
  const option = proposals[proposal]
  if (option?.total !== facts.total || option?.batches !== facts.batches) return null
  return { id, proposal, binding: binding(input, id) }
}

export function preview(input: Exercise, choice: Choice | null = null) {
  const { facts, rows, questions } = compare(input)
  const stop = (reason: string) => ({ selected: 0, reason, draft: null })
  if (questions.length || !facts) return stop(questions.join('；'))
  if (!choice) return stop('请经办人明确选择案例和拟议条款')
  const row = rows.find(item => item.id === choice.id)
  const current = select(input, choice.id, choice.proposal)
  if (!row || !current || choice.binding !== current.binding) return stop('原选择失效，请核对材料和许可后重选')
  const header = `流程 v${input.records.流程.version} · ${form} · ${facts.template}`
  const reason = facts.batches === 1 ? '本次已确认一次交齐' : '本次已确认两批均分'
  const draft = {
    main: `${header}\n第 1 条　${proposals[choice.proposal].text}`,
    attachment: [header, '第 1 条依据', facts.quantity, facts.delivery, facts.rule, row.citation, reason].join('\n'),
  }
  return { selected: 1, reason: '', draft }
}

// 仅核算给定阶段能否新增一份，不实施提交、审批或下载。
export function simulate(input: Exercise, choice: Choice | null, stage: '提交' | '通过后下载') {
  if (!choice || !preview(input, choice).draft) return 0
  if (stage === '提交') return [...common, choice.id].every(key => input.records[key].reviewer === '允许') ? 1 : 0
  return stage === '通过后下载' && [...common, choice.id].every(key => input.records[key].download === '允许') ? 1 : 0
}

function show(title: string, input: Exercise, choice: Choice | null) {
  const { facts, rows, questions } = compare(input)
  const { selected, reason, draft } = preview(input, choice)
  return [
    '\n' + title, facts && [facts.quantity, facts.delivery, facts.rule, facts.template].join(' ｜ '),
    ...rows.map(row => `${row.citation} · ${row.excerpt} → ${row.result}`),
    `候选 ${rows.length}、选入 ${selected}、待补 ${questions.length}`,
    draft ? `讨论稿\n${draft.main}\n附件清单\n${draft.attachment}` : '停止生成 · ' + reason,
  ].filter(Boolean).join('\n')
}

export function rehearsal() {
  const first = blueBox()
  const split = { ...first, receipt: 'R2' } as const
  const missing = { ...first, receipt: null }
  const revised = { ...first, list: 'M2' } as const
  const chosen = select(first, 'I7', '一次十二')
  const denied = blueBox()
  denied.records.I7.reviewer = '撤回'
  const withdrawn = changePermit(first, 'I7', '撤回')
  const restored = changePermit(withdrawn, 'I7', '允许')
  return [
    '蓝盒 · 固定虚构预演，仅供内部讨论，无实际提交、下载或法律结论',
    show('只看案例，尚未选择', first, null),
    show('选择 I7 和经办人拟议的一次交接条款', first, chosen),
    show('交接单改为 R2，选择 E7 和两批均分条款（12 ÷ 2 = 6 枚）', split, select(split, 'E7', '两批均分')),
    show('缺交接单，尝试选用 E7', missing, select(missing, 'E7', '两批均分')),
    show('选择前核对 M2 清单与 R2 交接单', { ...split, list: 'M2' }, null),
    show('清单换版，复查旧选择', revised, chosen),
    show('重新核对后选择新的 15 枚条款', revised, select(revised, 'I7', '一次十五')),
    `\n复核人无权，模拟提交 ${simulate(denied, chosen, '提交')} 份`,
    `通过后撤回，新增下载 ${simulate(withdrawn, chosen, '通过后下载')} 份。此前已保存的 1 份仍在终端，请停用并交负责人处理。`,
    show('重授后复查旧选择', restored, chosen),
  ].join('\n')
}

if (import.meta.main) console.log(rehearsal())
