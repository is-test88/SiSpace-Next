import { randomUUID } from 'node:crypto'
import type { PostgresState } from '../postgres/state.ts'
import type { FeatureContext } from '../features.ts'
import type { WorkspacePort } from '../http.ts'
import type { Directory } from '../identity/index.ts'
import { field, missing, Problem, type Actor } from '../platform/validation.ts'
import { nextAfter, parseCron, repeats, recentRunLimit, workCalendar, type Calendar, type Run, type Schedule, type SchedulePanel } from './calendar.ts'

type StoredSchedule = Omit<Schedule, 'runs' | 'calendar'>
type StoredTask = StoredSchedule & Actor & { binding: string }
type Task = StoredTask & Pick<Calendar, 'calendar'>
type Claim = { task: Task; id: string }
const minute = 60_000
const concurrency = 8
function invalid(message = '请检查任务参数。'): never {
  throw new Problem(400, 'INVALID_SCHEDULE', message)
}

function conflict(message = '任务已变化，请刷新后重试。'): never {
  throw new Problem(409, 'SCHEDULE_CONFLICT', message)
}

function only(body: Record<string, unknown>, keys: string[]) {
  if (Object.keys(body).some(k => !keys.includes(k))) invalid()
}

function key(raw: unknown) {
  if (typeof raw !== 'string' || !/^[a-z0-9-]{1,80}$/i.test(raw)) invalid()
  return raw
}

function nextTime(rule: Calendar, now: number) {
  if (rule.repeat === 'cron') {
    const cron = parseCron(rule.time)
    if (typeof cron === 'string' || cron.time !== rule.time) invalid('请核对 Cron 规则。')
  }
  return nextAfter(rule, now) ?? invalid(rule.repeat === 'workdays'
    ? '日历有效期内没有后续执行时间，请核对日历和北京时间。'
    : '请设置有效的执行时间。单次任务须选择北京时区的未来日期和时间。')
}

// 与账号目录同库，租户和用户使用目录原始 ID。每次咨询重新映射到平台组织命名空间。
// 任务记录留存执行依据与私聊 ID。回答、引用和历史始终由工作区按实时权限提供。
export class Schedules {
  #db: PostgresState
  #clock: () => number
  #inFlight = new Set<string>()

  constructor(db: PostgresState, clock: () => number = Date.now) {
    this.#db = db
    this.#clock = clock
  }

  #withCalendar<T extends StoredSchedule>(task: T): T & Pick<Calendar, 'calendar'> {
    if (task.repeat !== 'workdays') return task
    const row = this.#db.prepare('SELECT snapshot FROM schedule_calendars WHERE task=$1').get(task.id)
    const value = workCalendar(row && JSON.parse(String(row.snapshot)))
    return typeof value === 'string' ? task : { ...task, calendar: value }
  }

  #find(actor: Actor, id: string) {
    const task = this.#db.prepare('SELECT * FROM schedules WHERE tenantId=$1 AND userId=$2 AND id=$3')
      .get(actor.tenantId, actor.userId, id) as StoredTask | undefined
    return this.#withCalendar(task ?? missing())
  }

  async #panel({ actor, user, workspace, verify }: FeatureContext, trial?: {taskId?: string; requestId: string}): Promise<SchedulePanel> {
    const now = this.#clock()
    const rows = this.#db.prepare(`SELECT id,employeeId,name,prompt,repeat,time,date,nextAt,version
      FROM schedules WHERE tenantId=$1 AND userId=$2 ORDER BY rowid DESC`)
      .all(actor.tenantId, actor.userId) as StoredSchedule[]
    const runs = this.#db.prepare(`SELECT id,slot,kind,state,chatId,reason FROM schedule_runs
      WHERE task=$1 ORDER BY slot DESC LIMIT $2`)
    const tasks = rows.map(task => ({
      ...this.#withCalendar(task), runs: runs.all(task.id, recentRunLimit) as Run[],
    }))
    const panel: SchedulePanel = { now, tasks }
    // 不可见目标与不存在的目标都只返回本人面板，不查询其他人的记录。
    if (trial && trial.taskId === undefined) {
      // 先查全部本人试跑。截断后才判重会把另一个任务的旧记录误当成不存在。
      const matches = this.#db.prepare(`SELECT r.id,r.task FROM schedule_runs r JOIN schedules s ON s.id=r.task
        WHERE s.tenantId=$1 AND s.userId=$2 AND r.requestId=$3 AND r.kind='trial' LIMIT 2`)
        .all(actor.tenantId, actor.userId, trial.requestId)
      if (matches.length === 1) {
        const [row] = matches
        const task = tasks.find(item => item.id === row.task)
        const run = task?.runs.find(item => item.id === row.id && item.kind === 'trial')
        if (task && run) panel.trialReceipt = {taskId: task.id, requestId: trial.requestId, runId: run.id}
      }
    }
    const task = trial && tasks.find(item => item.id === trial.taskId)
    if (trial && task) {
      const row = this.#db.prepare("SELECT id FROM schedule_runs WHERE task=$1 AND requestId=$2 AND kind='trial'")
        .get(task.id, trial.requestId) as {id: string} | undefined
      if (row && task.runs.some(run => run.id === row.id && run.kind === 'trial'))
        panel.trialReceipt = {taskId: task.id, requestId: trial.requestId, runId: row.id}
    }
    if (tasks.some(task => task.runs.some(run => run.chatId))) {
      const visible = new Map((await workspace.conversations(user)).map(chat => [chat.id, chat.employeeId]))
      for (const task of tasks) {
        for (const run of task.runs) {
          if (run.chatId && visible.get(run.chatId) !== task.employeeId) run.chatId = null
        }
      }
    }
    verify()
    return panel
  }

  async #create({ actor, user, workspace, body, verify }: FeatureContext) {
    const base = ['employeeId', 'name', 'prompt', 'repeat', 'time', 'requestId']
    only(body, body.repeat === 'workdays' ? [...base, 'calendar', 'confirmed']
      : body.repeat === 'cron' ? [...base, 'confirmed'] : [...base, 'date'])
    const name = field(body.name, '任务名称', 64)
    const prompt = field(body.prompt, '任务问题', 4000)
    const employeeId = key(body.employeeId)
    const requestId = key(body.requestId)
    const repeat = field(body.repeat, '重复周期', 12) as Calendar['repeat']
    const cron = repeat === 'cron' ? parseCron(body.time) : undefined
    if (typeof cron === 'string') invalid(cron)
    if (cron && body.confirmed !== true) invalid('请核对 Cron 执行时间、频次和费用后确认。')
    const time = cron?.time ?? field(body.time, '执行时间', 5)
    const date = repeat === 'once' ? field(body.date, '执行日期', 10) : ''
    const calendar = repeat === 'workdays' ? workCalendar(body.calendar) : undefined
    if (typeof calendar === 'string') invalid(calendar)
    if (calendar && body.confirmed !== true) invalid('请确认日历的有效期、休息和补班日期。')
    const { tenantId, userId } = actor
    const binding = await workspace.scheduleBinding(user, employeeId)
    verify()
    this.#db.write(() => {
      const prior = this.#db.prepare(`SELECT * FROM schedules WHERE tenantId=$1 AND userId=$2 AND requestId=$3`)
        .get(tenantId, userId, requestId) as StoredTask | undefined
      if (prior) {
        if (prior.name !== name || prior.prompt !== prompt || prior.employeeId !== employeeId ||
            prior.repeat !== repeat || prior.date !== date || prior.time !== time ||
            JSON.stringify(this.#withCalendar(prior).calendar) !== JSON.stringify(calendar)) conflict()
        return
      }
      nextTime({ repeat, time, date, calendar }, this.#clock())
      const count = this.#db.prepare('SELECT count(*) AS n FROM schedules WHERE tenantId=$1 AND userId=$2')
        .get(tenantId, userId)!
      if (Number(count.n) >= 100) conflict('已达到每人 100 个任务上限，请先删除不再使用的任务。')
      const id = randomUUID()
      this.#db.prepare('INSERT INTO schedules VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NULL,1)')
        .run(id, tenantId, userId, requestId, employeeId, binding, name, prompt, repeat, time, date)
      if (calendar) this.#db.prepare('INSERT INTO schedule_calendars VALUES($1,$2)').run(id, JSON.stringify(calendar))
    })
  }

  #needsReview(id: string) {
    return !!this.#db.prepare("SELECT 1 FROM schedule_runs WHERE task=$1 AND state='review'").get(id)
  }

  #change(actor: Actor, id: string, version: unknown, action: string) {
    this.#db.write(() => {
      const task = this.#find(actor, id)
      if (task.version !== version) conflict()
      if (action === 'pause') {
        this.#db.prepare(`UPDATE schedule_runs SET state='cancelled',reason='已要求停止，请在私聊核对是否已生成。'
          WHERE task=$1 AND state='running'`).run(id)
      } else {
        if (this.#db.prepare("SELECT 1 FROM schedule_runs WHERE task=$1 AND state='running'").get(id))
          conflict('任务正在执行，请先停止。')
        if (action === 'review') {
          const n = this.#db.prepare("UPDATE schedule_runs SET state='checked' WHERE task=$1 AND state='review'").run(id)
          if (!n.changes) conflict()
        } else if (this.#needsReview(id)) conflict('请先核对上次执行记录。')
        if (action === 'remove') {
          if (task.nextAt !== null) conflict('请先暂停任务。')
          this.#db.prepare('DELETE FROM schedule_runs WHERE task=$1').run(id)
          this.#db.prepare('DELETE FROM schedules WHERE id=$1').run(id)
          return
        }
      }
      const next = action === 'enable' ? nextTime(task, this.#clock()) : null
      this.#db.prepare('UPDATE schedules SET nextAt=$1,version=version+1 WHERE id=$2').run(next, id)
    })
  }

  #expire(now: number) {
    // 恢复时不能推断模型是否已响应，保留未决状态供用户查账，不重放该请求。
    this.#db.prepare(`UPDATE schedules SET nextAt=NULL,version=version+1
      WHERE id IN (SELECT task FROM schedule_runs WHERE state='running' AND deadline<=$1)`).run(now)
    this.#db.prepare(`UPDATE schedule_runs SET state='review',reason='执行中断，结果未知。请核对私聊和调用记录。'
      WHERE state='running' AND deadline<=$1`).run(now)
  }

  // 在认领事务中合并共享账本与本机尚未退出的调用。暂停或过期不能提前释放本机名额。
  #available() {
    const active = new Set(this.#inFlight)
    for (const row of this.#db.prepare("SELECT id FROM schedule_runs WHERE state='running' LIMIT $1").all(concurrency))
      active.add(String(row.id))
    return Math.max(0, concurrency - active.size)
  }

  // 仅在持有状态写锁的事务内调用。相同分钟的手动与自动触发共用一个执行机会。
  #claim(task: Task, now: number, requestId?: string): Claim | undefined {
    const due = task.nextAt !== null && task.nextAt <= now
    if (!due && !requestId) return
    if (requestId) {
      if (this.#db.prepare('SELECT 1 FROM schedule_runs WHERE task=$1 AND requestId=$2').get(task.id, requestId)) return
      if (this.#needsReview(task.id)) conflict('请先核对上次执行记录。')
      if (!this.#available()) conflict('同时执行的任务已满，请稍后再试。')
    }
    const slot = due ? task.nextAt! : now - now % minute
    // 未知规则、损坏的快照和不匹配的到期时间均不能触发咨询。
    const cron = task.repeat === 'cron' ? parseCron(task.time) : undefined
    const badSlot = !Object.hasOwn(repeats, task.repeat) ||
      task.repeat === 'workdays' && !task.calendar ||
      cron && (typeof cron === 'string' || cron.time !== task.time) ||
      due && nextAfter(task, slot - 1) !== slot
    if (requestId && badSlot) conflict('日历或执行时间异常，请核对任务。')
    const late = now >= slot + minute
    if (requestId && late) conflict('计划时间已过，等待本轮调度完成后再试。')
    const active = this.#db.prepare("SELECT 1 FROM schedule_runs WHERE task=$1 AND state='running'").get(task.id)
    const occupied = this.#db.prepare('SELECT 1 FROM schedule_runs WHERE task=$1 AND slot=$2').get(task.id, slot)
    if (due) {
      this.#db.prepare('UPDATE schedules SET nextAt=$1,version=version+1 WHERE id=$2')
        .run(badSlot ? null : nextAfter(task, now), task.id)
    }
    if (occupied) {
      if (requestId) conflict('这一分钟已有执行记录，请稍后再试。')
      return
    }
    if (requestId && active) conflict('任务正在执行，请稍后查阅结果。')
    const reason = badSlot ? '日历或执行时间异常，已暂停。'
      : late ? '已错过执行时间，未补跑。' : active ? '上次执行尚未完成，本次跳过。' : null
    const id = randomUUID()
    this.#db.prepare(`INSERT INTO schedule_runs(id,task,requestId,slot,deadline,kind,state,reason)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`).run(id, task.id, requestId ?? null, slot, now + 150_000,
      requestId ? 'trial' : 'auto', reason ? 'missed' : 'running', reason)
    if (!due) this.#db.prepare('UPDATE schedules SET version=version+1 WHERE id=$1').run(task.id)
    if (!reason) return { id, task }
  }

  async #run({ id, task }: Claim, directory: Directory, workspace: WorkspacePort, signal: AbortSignal,
    authorized?: () => boolean) {
    const actor = { tenantId: task.tenantId, userId: task.userId }
    const allowed = () => !signal.aborted && (!authorized || authorized()) && directory.enabled(actor) &&
      !!this.#db.prepare("SELECT 1 FROM schedule_runs WHERE id=$1 AND state='running' AND deadline>$2")
        .get(id, this.#clock())
    let chatId: string | null = null
    let reason: string | null = null
    this.#inFlight.add(id)
    try {
      if (!allowed()) missing()
      const thread = await workspace.turn(directory.subject(actor), {
        employeeId: task.employeeId, text: task.prompt, requestId: 'schedule-' + id,
      }, allowed, { signal }, task.binding)
      if (!allowed()) missing()
      chatId = thread.id
    } catch (error) {
      // 不将上游错误正文、个人信息或请求凭据写入运行记录。
      reason = error instanceof Problem && ['MODEL_CHANGED', 'NOT_FOUND', 'UNAUTHENTICATED', 'MODEL_UNAVAILABLE'].includes(error.code)
        ? '账号、咨询授权或模型已变化，请核对权限和模型。授权或路由变更后请新建任务。'
        : '结果未确认，请在私聊和调用记录中核对。不会自动重发。'
    } finally {
      this.#inFlight.delete(id)
    }
    this.#db.write(() => {
      const result = this.#db.prepare(`UPDATE schedule_runs SET chatId=$1,reason=$2,state=$3
        WHERE id=$4 AND state='running'`).run(chatId, reason, reason ? 'review' : 'done', id)
      if (result.changes && reason) this.#db.prepare('UPDATE schedules SET nextAt=NULL,version=version+1 WHERE id=$1').run(task.id)
    })
  }

  async tick(directory: Directory, workspace: WorkspacePort, signal: AbortSignal) {
    if (signal.aborted) return
    const claims = this.#db.write(() => {
      const now = this.#clock()
      this.#expire(now)
      // 已过期的批次只补记状态，不能让积压的旧记录占用当前分钟的执行机会。
      const late = this.#db.prepare('SELECT * FROM schedules WHERE nextAt<=$1 ORDER BY nextAt,id LIMIT $2')
        .all(now - minute, concurrency) as StoredTask[]
      for (const task of late) this.#claim(this.#withCalendar(task), now)
      const due = this.#db.prepare('SELECT * FROM schedules WHERE nextAt>$1 AND nextAt<=$2 ORDER BY nextAt,id LIMIT $3')
        .all(now - minute, now, this.#available()) as StoredTask[]
      return due.map(task => this.#claim(this.#withCalendar(task), now)).filter(claim => claim !== undefined)
    })
    const results = await Promise.allSettled(claims.map(claim => this.#run(claim, directory, workspace, signal)))
    const failure = results.find(result => result.status === 'rejected')
    if (failure) throw failure.reason
  }

  async handle(context: FeatureContext): Promise<SchedulePanel> {
    const { method, path, actor, user, body, directory, workspace, verify, signal } = context
    verify()
    if (method === 'GET' && !path) return this.#panel(context)
    if (method === 'GET') {
      const byRequest = /^\/trial-receipts\/([^/]+)$/.exec(path)
      if (byRequest) return this.#panel(context, {requestId: key(byRequest[1])})
      const lookup = /^\/([a-f0-9-]{36})\/trial-receipts\/([^/]+)$/.exec(path)
      if (!lookup) missing()
      return this.#panel(context, {taskId: lookup[1], requestId: key(lookup[2])})
    }
    if (method !== 'POST') missing()
    if (!path) await this.#create(context)
    else {
      const route = /^\/([a-f0-9-]{36})\/(trial|enable|pause|review|remove)$/.exec(path)
      if (!route) missing()
      const [, id, action] = route
      if (action === 'trial') {
        only(body, ['requestId'])
        const {claim, requestId} = this.#db.write(() => {
          const now = this.#clock()
          this.#expire(now)
          const task = this.#find(actor, id)
          const requestId = key(body.requestId)
          return {claim: this.#claim(task, now, requestId), requestId}
        })
        if (claim) await this.#run(claim, directory, workspace, signal, context.authorized)
        return this.#panel(context, {taskId: id, requestId})
      } else {
        only(body, ['version'])
        if (action === 'enable') {
          const task = this.#find(actor, id)
          if (task.binding !== await workspace.scheduleBinding(user, task.employeeId))
            conflict('咨询权限或模型已变化，请重新创建任务。')
          verify()
        }
        this.#change(actor, id, body.version, action)
      }
    }
    return this.#panel(context)
  }
}
