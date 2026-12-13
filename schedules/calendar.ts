// 固定北京时间。所有服务端持久时间均为 Unix 毫秒，浏览器时区不参与计算。
const offset = 8 * 3_600_000
const day = 86_400_000
export const repeats = {
  daily: '每天', weekdays: '周一至周五', workdays: '按工作日历', mon: '每周一', tue: '每周二', wed: '每周三',
  thu: '每周四', fri: '每周五', sat: '每周六', sun: '每周日', once: '仅一次', cron: '自定义 Cron',
}
export type WorkCalendar = { version: string; start: string; end: string; rest: string[]; extra: string[] }
export type Calendar = { repeat: keyof typeof repeats; time: string; date?: string; calendar?: WorkCalendar }
export type Run = {
  id: string
  slot: number
  kind: 'auto' | 'trial'
  state: 'running' | 'done' | 'review' | 'checked' | 'missed' | 'cancelled'
  chatId: string | null
  reason: string | null
}
export type Schedule = Calendar & {
  id: string; name: string; prompt: string; employeeId: string
  version: number; nextAt: number | null; runs: Run[]
}
export type SchedulePanel = {
  now: number; tasks: Schedule[]
  trialReceipt?: {taskId: string; requestId: string; runId: string}
}
export const recentRunLimit = 20
export const calendarNoticeDays = 7
export const calendarFileLimit = 128 * 1024
const weekdays = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
const calendarFields = ['version', 'start', 'end', 'rest', 'extra']

export function beijing(ms: number) {
  return new Date(ms + offset).toISOString().slice(0, 16).replace('T', ' ')
}

export function upcomingCalendarCutoff(calendar: WorkCalendar, now: number): number | null {
  const today = Math.floor((now + offset) / day) * day - offset
  const cutoff = Date.parse(calendar.end + 'T00:00:00+08:00') + day
  return now < cutoff && cutoff <= today + (calendarNoticeDays + 1) * day ? cutoff : null
}

function isDate(date: unknown): date is string {
  if (typeof date !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(date)) return false
  const instant = Date.parse(date + 'T00:00:00+08:00')
  return Number.isFinite(instant) && beijing(instant).slice(0, 10) === date
}

// 前端预览和服务端保存采用同一校验。排序使同一批日期的不同粘贴顺序可安全重试。
export function workCalendar(raw: unknown): WorkCalendar | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return '工作日历必须是一个 JSON 对象。'
  const unknown = Object.keys(raw).find(key => !calendarFields.includes(key))
  if (unknown !== undefined) return '日历包含未知字段 ' + JSON.stringify(unknown.slice(0, 48)) + '。'
  const {version, start, end, rest, extra} = raw as Partial<WorkCalendar>
  if (typeof version !== 'string' || !version.trim() || version.trim().length > 48 ||
      !version.isWellFormed() || /[\x00-\x1f\x7f]/.test(version)) return '请填写日历版本，最多 48 个字符。'
  if (!isDate(start)) return '生效日期（start）必须是有效日期，格式为 YYYY-MM-DD。'
  if (!isDate(end)) return '截止日期（end）必须是有效日期，格式为 YYYY-MM-DD。'
  if (start > end) return '截止日期不能早于生效日期。'
  if (Date.parse(end) - Date.parse(start) >= 732 * day) return '日历有效期含首尾最多 732 天。'
  if (!Array.isArray(rest)) return '休息日期（rest）必须是数组。'
  if (!Array.isArray(extra)) return '补班日期（extra）必须是数组。'
  if (rest.length + extra.length > 732) return '休息和补班日期合计最多 732 天。'
  const restError = checkCalendarDates(rest, '休息日期', start, end)
  if (restError) return restError
  const extraError = checkCalendarDates(extra, '补班日期', start, end)
  if (extraError) return extraError
  const restDays = new Set(rest)
  const conflict = extra.find(date => restDays.has(date))
  if (conflict) return conflict + ' 同时被设置为休息和补班。'
  return {version: version.trim(), start, end, rest: rest.toSorted(), extra: extra.toSorted()}
}

function checkCalendarDates(values: unknown[], label: string, start: string, end: string) {
  const dates = new Set<string>()
  for (const [index, date] of values.entries()) {
    if (!isDate(date)) return `${label}第 ${index + 1} 项必须是有效日期，格式为 YYYY-MM-DD。`
    if (date < start || date > end) return label + ' ' + date + ' 不在日历有效期内。'
    if (dates.has(date)) return label + ' ' + date + ' 重复。'
    dates.add(date)
  }
}

export async function readWorkCalendar(file: Pick<File, 'size' | 'arrayBuffer'>): Promise<WorkCalendar | string> {
  if (file.size > calendarFileLimit) return '日历文件超过 128 KiB，请选择较小的 JSON 文件。'
  let bytes: ArrayBuffer
  try { bytes = await file.arrayBuffer() }
  catch { return '无法读取日历文件，请重新选择。' }
  let json: string
  try { json = new TextDecoder('utf-8', {fatal:true}).decode(bytes) }
  catch { return '日历文件必须使用 UTF-8 编码。' }
  let raw: unknown
  try { raw = JSON.parse(json) }
  catch { return '日历文件不是有效的 JSON，请核对文件格式。' }
  return workCalendar(raw)
}

function isWorkday(date: string, regular: boolean, rest: Set<string>, extra: Set<string>) {
  return extra.has(date) || regular && !rest.has(date)
}

type DateRange = Pick<WorkCalendar, 'start' | 'end'>

function dateAt(ms: number) {
  return new Date(ms).toISOString().slice(0, 10)
}

function outside(range: DateRange, overlap: DateRange | null): DateRange[] {
  if (!overlap) return [{start: range.start, end: range.end}]
  const ranges: DateRange[] = []
  if (range.start < overlap.start) ranges.push({start: range.start, end: dateAt(Date.parse(overlap.start) - day)})
  if (range.end > overlap.end) ranges.push({start: dateAt(Date.parse(overlap.end) + day), end: range.end})
  return ranges
}

export function compareWorkCalendars(prior: WorkCalendar, draft: WorkCalendar) {
  const start = prior.start > draft.start ? prior.start : draft.start
  const end = prior.end < draft.end ? prior.end : draft.end
  const overlap = start <= end ? {start, end} : null
  const addedWork: string[] = []
  const addedRest: string[] = []
  const priorRest = new Set(prior.rest), priorExtra = new Set(prior.extra)
  const draftRest = new Set(draft.rest), draftExtra = new Set(draft.extra)
  for (let dateMs = Date.parse(start); dateMs <= Date.parse(end); dateMs += day) {
    const date = dateAt(dateMs)
    const weekday = new Date(dateMs).getUTCDay()
    const regular = weekday > 0 && weekday < 6
    const wasWorking = isWorkday(date, regular, priorRest, priorExtra)
    const isWorking = isWorkday(date, regular, draftRest, draftExtra)
    if (wasWorking !== isWorking) (isWorking ? addedWork : addedRest).push(date)
  }
  return {overlap, addedWork, addedRest, addedCoverage: outside(draft, overlap), removedCoverage: outside(prior, overlap)}
}

const cronFields = [
  ['分钟', 0, 59], ['小时', 0, 23], ['日', 1, 31], ['月', 1, 12], ['星期', 0, 7],
] as const

export function parseCron(raw: unknown) {
  if (typeof raw !== 'string' || raw.length > 512 || /[^ -~]/.test(raw))
    return 'Cron 限 512 个字符，请用半角空格分隔五段。'
  const fields = raw.trim().split(/ +/)
  if (fields.length !== 5) return '请按分钟、小时、日、月、星期填写五段，不含秒或年份。'
  const values: number[][] = []
  const normalized: string[] = []
  for (const [i, [label, min, max]] of cronFields.entries()) {
    const set = new Set<number>()
    const field = fields[i]
    for (const part of field.split(',')) {
      const match = /^(\*|\d{1,2})(?:-(\d{1,2}))?(?:\/(\d{1,2}))?$/.exec(part)
      if (!match || match[1] === '*' && (match[2] || part !== field))
        return label + '只支持数字、逗号列表、升序范围和步长，例如 *、1,3、1-5/2。'
      const [, base, end, stride] = match
      const first = base === '*' ? min : Number(base)
      const last = end ? Number(end) : base === '*' || stride ? max : first
      const step = Number(stride ?? 1)
      if (first < min || last > max || last < first || step < 1 || step > max - min + 1)
        return label + '范围为 ' + min + '–' + max + '，不能倒序，步长为 1–' + (max - min + 1) + '。'
      for (let n = first; n <= last; n += step) set.add(i === 4 && n === 7 ? 0 : n)
    }
    const sorted = [...set].sort((a, b) => a - b)
    values.push(sorted)
    normalized.push(field === '*' ? '*' : sorted.join(','))
  }
  const [minutes, hours, dates, months, weekdays] = values
  const anyDate = normalized[2] === '*', anyWeekday = normalized[4] === '*'
  const monthDays = [31,29,31,30,31,30,31,31,30,31,30,31]
  if (anyWeekday && !months.some(m => dates[0] <= monthDays[m - 1]))
    return '所选月份没有符合条件的日期，请修改日或月。'
  return {time: normalized.join(' '), minutes, hours, dates, months, weekdays, anyDate, anyWeekday}
}

type Cron = Exclude<ReturnType<typeof parseCron>, string>

function cronAfter(cron: Cron, now: number) {
  const today = Math.floor((now + offset) / day) * day
  // 最稀疏的是 2 月 29 日，跨非闰世纪最多相隔八年。日与星期同时限定取并集。
  for (let midnight = today; midnight <= today + 8 * 366 * day; midnight += day) {
    const date = new Date(midnight)
    if (!cron.months.includes(date.getUTCMonth() + 1)) continue
    if (!(cron.anyDate && cron.anyWeekday ||
          !cron.anyDate && cron.dates.includes(date.getUTCDate()) ||
          !cron.anyWeekday && cron.weekdays.includes(date.getUTCDay()))) continue
    for (const hour of cron.hours) {
      const start = midnight - offset + hour * 3_600_000
      if (start + 3_600_000 <= now) continue
      const minute = cron.minutes.find(m => start + m * 60_000 > now)
      if (minute !== undefined) return start + minute * 60_000
    }
  }
  return null
}

export function nextAfter({ repeat, time, date, calendar }: Calendar, now: number): number | null {
  if (repeat === 'cron') {
    const cron = parseCron(time)
    return typeof cron === 'string' || !Number.isSafeInteger(now) ? null : cronAfter(cron, now)
  }
  if (!Object.hasOwn(repeats, repeat) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) return null
  if (repeat === 'once') {
    if (!date || !/^\d{4}-\d\d-\d\d$/.test(date)) return null
    const ms = Date.parse(date + 'T' + time + ':00+08:00')
    return ms > now && beijing(ms) === date + ' ' + time ? ms : null
  }
  const today = Math.floor((now + offset) / day) * day - offset
  const [hour, minute] = time.split(':').map(Number)
  let first = today
  let last = today + 7 * day
  if (repeat === 'workdays') {
    const valid = workCalendar(calendar)
    if (typeof valid === 'string') return null
    first = Math.max(first, Date.parse(valid.start) - offset)
    last = Date.parse(valid.end) - offset
  }
  const rest = new Set(calendar?.rest)
  const extra = new Set(calendar?.extra)
  for (let midnight = first; midnight <= last; midnight += day) {
    const ms = midnight + (hour * 60 + minute) * 60_000
    if (ms <= now) continue
    const weekday = new Date(ms + offset).getUTCDay()
    const regular = weekday > 0 && weekday < 6
    if (repeat === 'workdays') {
      const date = beijing(ms).slice(0, 10)
      if (isWorkday(date, regular, rest, extra)) return ms
    } else if (repeat === 'daily' || weekdays[weekday] === repeat || (repeat === 'weekdays' && regular)) return ms
  }
  return null
}

export function preview(rule: Calendar, now: number) {
  const slots: number[] = []
  for (let i = 0; i < 5; i++) {
    const next = nextAfter(rule, slots.at(-1) ?? now)
    if (next === null) break
    slots.push(next)
  }
  return slots
}
