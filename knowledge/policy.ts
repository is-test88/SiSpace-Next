export function canonical(text: string) {
  return text.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ')
}

export function record(input: unknown, keys: string[], label: string, optional: string[] = []): Record<string,unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      !keys.every(k => Object.hasOwn(input,k)) || Object.keys(input).some(k => !keys.includes(k) && !optional.includes(k)))
    throw new Error(label + '的字段不完整或含未知字段。')
  return input as Record<string,unknown>
}

export function entity(value: unknown, label: string, min = 1, max = 80) {
  if (typeof value !== 'string' || !value.isWellFormed() || value.trim() !== value ||
      value.length < min || value.length > max || canonical(value).length < min ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) || !/[\p{L}\p{N}]/u.test(value))
    throw new Error(label + '须为 ' + min + ' 到 ' + max + ' 个字符的名称，不含首尾空白或控制字符。')
  return value
}

export type Policy = {
  from?: string; until?: string; region?: string; company?: string; people?: string
  slot?: string; priority?: number
}
export const dimensions = [['地区','region'],['主体','company'],['人员','people']] as const
export type Choice = {field: typeof dimensions[number][0] | '实体'; values: string[]}
type Field = Choice['field'] | '日期' | '范围'
type Filters = Partial<Record<Field,string>>
const idPattern = /^[a-z][a-z0-9_-]{1,47}$/

export function identifier(value: unknown, label: string) {
  if (typeof value !== 'string' || !idPattern.test(value))
    throw Error(label + '须为小写字母开头的 2 至 48 位字母、数字、下划线或连字符。')
  return value
}
export function isDate(value: unknown): value is string {
  return typeof value === 'string' && /^(?!0000)\d{4}-\d\d-\d\d$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value
}

export function validatePolicy(input: unknown, content: string, label: string) {
  const fields = record(input, [], label, ['from','until','region','company','people','slot','priority'])
  if (!Object.keys(fields).length) throw Error(label + '不能为空。')
  const result: Policy = {}
  for (const key of ['from','until'] as const) if (Object.hasOwn(fields,key)) {
    const date = fields[key]
    if (!isDate(date)) throw Error(label + '须使用真实的 YYYY-MM-DD 日期。')
    result[key] = date
  }
  if (result.from && result.until && result.from > result.until) throw Error('截止日期不能早于生效日期。')
  for (const [name,key] of dimensions) if (Object.hasOwn(fields,key)) {
    const value = entity(fields[key],label + name,2,40)
    if (!content.includes(value) || /[【】]/u.test(value)) throw Error(name + '须逐字出现在本段原文中，不能包含【】。')
    result[key] = value
  }
  if (Object.hasOwn(fields,'slot')) result.slot = identifier(fields.slot,'互斥组')
  if (Object.hasOwn(fields,'priority')) {
    const n = fields.priority
    if (!result.slot || typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 99)
      throw Error('优先级须同时指定互斥组，并填写 0 至 99 的整数。')
    result.priority = n
  }
  return result
}

// 只接受连续的显式前缀。日期、地点、人群和否定表达都不能由正文自动推定。
const prefix = /^【(日期|范围|地区|主体|人员|实体)[:：]([^【】]*)】/u
export function parseQuery(question: string) {
  let rest = question.trim()
  const filters: Filters = {}
  let invalid = false
  for (let part; (part = prefix.exec(rest));) {
    const field = part[1] as Field
    const value = part[2]
    if (Object.hasOwn(filters,field) || (field === '日期' ? !isDate(value) :
      field === '实体' ? !idPattern.test(value) : !value.trim() || value.length > 40 ||
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value))) invalid = true
    filters[field] = canonical(value)
    rest = rest.slice(part[0].length).trimStart()
  }
  const text = canonical(rest).replace(/[。？！?!]+$/u,'')
  return {filters,text,invalid: invalid || /【(日期|范围|地区|主体|人员|实体)[:：]/u.test(text) ||
    !text && Object.keys(filters).length > 0}
}

export function withChoice(question: string, field: Field, value: string) {
  let rest = question.trim()
  let other = ''
  for (let part; (part = prefix.exec(rest));) {
    if (part[1] !== field) other += part[0]
    rest = rest.slice(part[0].length).trimStart()
  }
  return '【' + field + '：' + value + '】' + other + rest
}
export const withScope = (question: string, scope: string) => withChoice(question,'范围',scope)
export const queryText = (query: string) => parseQuery(query).text
export const questionScope = (query: string) => parseQuery(query).filters.范围
export function effectiveDate(question: string, at = Date.now()) {
  return parseQuery(question).filters.日期 ?? new Date(at + 8 * 3_600_000).toISOString().slice(0,10)
}
