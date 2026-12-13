import {useEffect, useLayoutEffect, useId, useRef, useState, type FormEvent} from 'react'
import * as api from './api.ts'
import {Glyph, Modal, Status, reason} from './ui.tsx'
import {
  beijing, calendarNoticeDays, compareWorkCalendars, nextAfter, parseCron, preview, readWorkCalendar, recentRunLimit, repeats,
  upcomingCalendarCutoff, workCalendar, type Calendar, type Run, type Schedule, type SchedulePanel, type WorkCalendar,
} from '../schedules/calendar.ts'

type Props = {trialFeedback?: TrialFeedbackProps; data: api.Workspace; refresh: () => void; openThread: (id: string) => void}
const commands = {enable: '启用', pause: '暂停', trial: '立即试跑', review: '确认已核对', remove: '删除任务'}
type Command = keyof typeof commands
type Edit = {action: 'create'; key: string; seed?: Schedule; calendarFirst?: boolean} | {action: Command; task: Schedule; key: string}
type ComparisonRead = 'checking' | 'ready' | 'failed'
type FileStatus = {kind: 'reading'} | {kind: 'done' | 'error'; message: string}
const reviewedNotice = '已核对，任务保持暂停。'
const state: Record<Run['state'], string> = {
  running: '执行中', done: '回答已生成', review: '待核对', checked: '已核对', missed: '已跳过', cancelled: '已停止',
}

function CronSummary({time, online}: {time: string; online: boolean}) {
  const cron = parseCron(time)
  if (typeof cron === 'string') return <p className="warning" role="status">{cron}</p>
  const {minutes, hours, dates, months, weekdays, anyDate, anyWeekday} = cron
  const allDays = !anyDate && dates.length === 31 || !anyWeekday && weekdays.length === 7
  const days = [!anyDate && dates.join('、') + ' 日',
    !anyWeekday && weekdays.map(n => '周' + '日一二三四五六'[n]).join('、')].filter(Boolean).join('或')
  const count = minutes.length * hours.length
  const times = count <= 8 ? hours.flatMap(hour => minutes.map(minute =>
    String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0'))).join('、')
    : (hours.length === 24 ? '每小时' : hours.join('、') + ' 时') +
      (minutes.length === 60 ? '每分钟' : '的 ' + minutes.join('、') + ' 分')
  return <div className="schedule-cron" role="status">
    <strong>{months.length === 12 ? '每月' : months.join('、') + ' 月'} · {allDays || !days ? '每天' : days} · 每个匹配日 {count} 次</strong>
    {allDays && !anyDate && !anyWeekday && <p>日和星期取并集，其中一段已覆盖全部日期，所选月份每天都会执行。</p>}
    <p>北京时间 {times} 执行，不随调休调整。</p>
    <p>{online ? '每次咨询都可能产生模型费用，频次越高，累计费用可能越高。' : '当前仅检索资料，不调用模型。使用远程模型时，每次咨询都可能产生费用。'}</p>
  </div>
}

function canonicalCron(time: string) {
  const cron = parseCron(time)
  return typeof cron !== 'string' && cron.time === time
}

function slotsList(slots: number[], rule: Calendar) {
  return <ol className="schedule-preview" aria-label="预计触发时间">
    {slots.map(ms => {
      const time = beijing(ms)
      const day = new Date(time.slice(0,10)).getUTCDay()
      return <li key={ms}>
        <time>{time}</time> 周{'日一二三四五六'[day]}
        {rule.calendar?.extra.includes(time.slice(0,10)) && <span>补班</span>}
      </li>
    })}
  </ol>
}

const dates = (input: string) => input.split(/[\s,，、;；]+/u).filter(Boolean)
const fields = (calendar: WorkCalendar) => ({...calendar, rest:calendar.rest.join('，'), extra:calendar.extra.join('，')})
const rangeText = ({start, end}: Pick<WorkCalendar, 'start' | 'end'>) => start === end ? start : start + ' 至 ' + end

function CalendarDates({prior, draft}: {prior: WorkCalendar; draft: WorkCalendar}) {
  const {overlap, addedWork, addedRest, addedCoverage, removedCoverage} = compareWorkCalendars(prior, draft)
  return <details className="schedule-date-difference">
    <summary>工作日变化 · {overlap ? `新增出勤 ${addedWork.length} 天，改为休息 ${addedRest.length} 天` : '有效期无重叠'}
      {!!overlap && !!(addedCoverage.length + removedCoverage.length) && '，覆盖有变'}
    </summary>
    {overlap ? <>
      <p>共同覆盖　{rangeText(overlap)}</p>
      {!!addedWork.length && <p><strong>新增出勤</strong>　{addedWork.join('、')}</p>}
      {!!addedRest.length && <p><strong>改为休息</strong>　{addedRest.join('、')}</p>}
    </> : <p>有效期无重叠，无法比较工作日变化。</p>}
    <p><strong>扩大的覆盖</strong>　{addedCoverage.map(rangeText).join('、') || '无'}</p>
    <p><strong>缩小的覆盖</strong>　{removedCoverage.map(rangeText).join('、') || '无'}</p>
  </details>
}

function covered(calendar: WorkCalendar, slot: number) {
  const date = beijing(slot).slice(0, 10)
  return calendar.start <= date && date <= calendar.end
}

function shortPreview(calendar: WorkCalendar, slots: number[], now: number) {
  if (slots.length === 5) return ''
  const expires = Date.parse(calendar.end + 'T00:00:00+08:00') + 86_400_000
  if (now >= expires) return `日历已到期（截止 ${calendar.end}）`
  return slots.length ? `有效期内仅 ${slots.length} 次（截止 ${calendar.end}）`
    : `截止 ${calendar.end}，没有后续执行时间`
}

function Comparison({prior, draft, rule, now, oldSlots, newSlots}: {
  prior: Schedule & {calendar: WorkCalendar}; draft: WorkCalendar; rule: Calendar; now: number
  oldSlots: number[]; newSlots: number[]
}) {
  const oldRule = {...rule, calendar:prior.calendar}
  const newRule = {...rule, calendar:draft}
  const days = Array.from(new Set([...oldSlots, ...newSlots])).sort((a, b) => a - b)
  const rows = days.map(slot => {
    const wasCovered = covered(prior.calendar, slot)
    const isCovered = covered(draft, slot)
    const before = oldSlots.includes(slot)
    const after = newSlots.includes(slot)
    const wasScheduled = before || nextAfter(oldRule, slot - 1) === slot
    const isScheduled = after || nextAfter(newRule, slot - 1) === slot
    const status = !wasCovered ? '仅新版覆盖' : !isCovered ? '仅旧版覆盖'
      : !wasScheduled ? '新增执行' : !isScheduled ? '减少执行' : before && after ? '不变'
        : before ? '移出前五次' : '移入前五次'
    return {slot, status, before, after, wasScheduled, isScheduled, wasCovered, isCovered}
  })
  const cell = (slot: number, inPreview: boolean, scheduled: boolean, inRange: boolean) => inPreview
    ? <time dateTime={new Date(slot).toISOString()}>{beijing(slot)}</time>
    : !inRange ? '未覆盖' : scheduled ? '前五次之后' : '无执行'
  const changed = rows.filter(row => row.status !== '不变')
  const unchanged = rows.filter(row => row.status === '不变')
  const added = changed.filter(row => row.status === '新增执行').length
  const removed = changed.filter(row => row.status === '减少执行').length
  const other = changed.length - added - removed
  const summary = [
    added ? `新增 ${added} 次执行` : '',
    removed ? `减少 ${removed} 次执行` : '',
    other ? `${other} 个日期的覆盖或前五次位置变化` : '',
  ].filter(Boolean).join(' · ')
  return <section className="schedule-impact" aria-label="新旧日历执行对照">
    <h3>未来五次执行 · 北京时间</h3>
    <p className="schedule-impact-summary" role="status">{rows.length
      ? summary || '未来五次执行日期相同'
      : '两份日历均无后续执行时间'}</p>
    <p className="schedule-baseline">同按草稿的 {rule.time} 计算，基准 {beijing(now)}。
      {prior.time !== rule.time && ` 原任务设置为 ${prior.time}。`}
    </p>
    <table>
      <thead><tr>
        <th scope="col">变化</th>
        <th scope="col">原计划 <small>{prior.name} · {prior.calendar.version}</small></th>
        <th scope="col">新草稿 <small>{draft.version}</small></th>
      </tr></thead>
      <tbody>
        {[...changed, ...unchanged].map(({slot, status, before, after, wasScheduled, isScheduled, wasCovered, isCovered}) =>
          <tr key={slot} className={status === '不变' ? undefined : 'schedule-impact-change'}>
            <th scope="row">{status}</th>
            <td>{cell(slot, before, wasScheduled, wasCovered)}</td>
            <td>{cell(slot, after, isScheduled, isCovered)}</td>
          </tr>)}
        {(oldSlots.length < 5 || newSlots.length < 5) && <tr className="schedule-impact-limit">
          <th scope="row">可预览次数</th>
          <td>{shortPreview(prior.calendar, oldSlots, now) || '5 次'}</td>
          <td>{shortPreview(draft, newSlots, now) || '5 次'}</td>
        </tr>}
      </tbody>
    </table>
    <CalendarDates prior={prior.calendar} draft={draft}/>
  </section>
}

type PendingSave = 'unknown' | 'loading' | 'failed' | 'ready'

function PendingNotice({status, tasks, refresh, discard, confirming, confirm}: {
  status: PendingSave; tasks: Schedule[]; refresh: () => void; discard: () => void
  confirming: boolean; confirm: (value: boolean) => void
}) {
  const message = useRef<HTMLParagraphElement>(null)
  const keep = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => { (confirming ? keep.current : message.current)?.focus() }, [confirming])
  return <section className="schedule-pending" aria-label="保存结果待核实">
    <p className="warning" tabIndex={-1} ref={message} role="alert">暂时无法确认是否保存。可刷新列表查看，仍不确定请联系管理员核实。</p>
    <p className="muted">草稿仅供查看，离开或重载页面会丢失。关闭不会撤销可能已保存的任务，再次新建可能造成重复。</p>
    <div className="schedule-controls">
      {confirming ? <>
        <button type="button" className="secondary" ref={keep} onClick={() => confirm(false)}>保留草稿</button>
        <button type="button" className="danger" onClick={discard}>确认丢弃草稿</button>
      </> : <>
        <button type="button" className="primary" aria-disabled={status === 'loading'}
          onClick={() => { if (status !== 'loading') refresh() }}>刷新任务列表</button>
        <button type="button" className="secondary" onClick={() => confirm(true)}>关闭并丢弃草稿</button>
      </>}
    </div>
    <p role="status" className="muted">{status === 'loading' ? '正在刷新任务列表…'
      : status === 'failed' ? '暂时无法读取列表，请再次刷新。'
      : status === 'ready' ? `当前列表共 ${tasks.length} 项，无法据此确认本次保存结果。` : ''}</p>
    {status === 'ready' && tasks.length > 0 && <ul aria-label="当前任务列表" tabIndex={0}>
      {tasks.map(task => <li key={task.id}>{task.name} · {repeats[task.repeat]} {task.time} · {scheduleStatus(task)}</li>)}
    </ul>}
  </section>
}

function NewTask({pending, refreshList, data, panel, seed, calendarFirst, comparisonRead, reloadComparison, submit, busy, error, close}: Pick<Props, 'data'> & {
  pending?: PendingSave; refreshList: () => void
  panel: SchedulePanel; seed?: Schedule; calendarFirst?: boolean; comparisonRead: ComparisonRead; reloadComparison: () => void
  submit: (form: Record<string, unknown>, check?: (next: SchedulePanel) => boolean) => void
  busy: boolean; error: string; close: () => void
}) {
  const [confirming, confirm] = useState(false)
  const {now} = panel
  const year = beijing(now).slice(0, 4)
  const [rule, setRule] = useState<Calendar>({
    repeat: seed?.repeat ?? (calendarFirst ? 'workdays' : 'daily'),
    time: seed?.time ?? '09:00', date: beijing(now).slice(0, 10),
  })
  const [draft, setDraft] = useState(seed?.calendar
    ? fields(seed.calendar)
    : {version:'', start:year+'-01-01', end:year+'-12-31', rest:'', extra:''})
  const [confirmation, setConfirmation] = useState<string>()
  const [reviewChanged, setReviewChanged] = useState(false)
  const [oldId, setOldId] = useState(seed?.id ?? '')
  const [fileStatus, setFileStatus] = useState<FileStatus>()
  const fileSequence = useRef(0)
  const comparisonId = useId()
  const fileId = useId()
  const custom = rule.repeat === 'workdays'
  const cron = rule.repeat === 'cron'
  const requiresReview = custom || cron
  const clockDraft = useRef('09:00')
  const cronDraft = useRef('0 9 * * 1-5')
  const employees = new Set(data.employees.map(employee => employee.id))
  const visibleCalendars = (current: SchedulePanel) => current.tasks.filter(
    (task): task is Schedule & {calendar: WorkCalendar} => !!task.calendar && employees.has(task.employeeId))
  const saved = visibleCalendars(panel)
  const old = comparisonRead === 'ready' ? saved.find(task => task.id === oldId) : undefined
  const oldUnavailable = comparisonRead === 'ready' && !!oldId && !old
  useEffect(() => () => {fileSequence.current++}, [])
  const checked = custom ? workCalendar({...draft, rest:dates(draft.rest), extra:dates(draft.extra)}) : undefined
  const calendar = typeof checked === 'string' ? undefined : checked
  const timeValid = /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(rule.time)
  const seedUnavailable = seed && !employees.has(seed.employeeId)

  function reviewAt(baseline: number, prior: typeof old) {
    const slots = preview({...rule, calendar}, baseline)
    if (cron) return {slots, oldSlots: [], key: slots.length ? JSON.stringify([rule.time, slots]) : undefined}
    const oldSlots = prior ? preview({...rule, calendar: prior.calendar}, baseline) : []
    const key = calendar && slots.length && (!oldId || prior)
      ? JSON.stringify([rule.repeat, rule.time, calendar, slots, prior && [
        prior.id, prior.time, prior.calendar, oldSlots, shortPreview(prior.calendar, oldSlots, baseline),
      ]])
      : undefined
    return {slots, oldSlots, key}
  }

  const {slots, oldSlots, key} = reviewAt(now, old)
  const reviewKey = comparisonRead === 'ready' ? key : undefined
  const confirmed = !!reviewKey && confirmation === reviewKey
  if (confirmation && confirmation !== reviewKey) {
    setConfirmation(undefined)
    setReviewChanged(true)
  }
  const valid = !seedUnavailable && !!slots.length && (!requiresReview || confirmed && fileStatus?.kind !== 'reading')

  function clearConfirmation() {
    setConfirmation(undefined)
    setReviewChanged(false)
  }

  function updateDraft(next: typeof draft) {
    fileSequence.current++
    setFileStatus(undefined)
    clearConfirmation()
    setDraft(next)
  }
  async function importFile(file: File) {
    const seq = ++fileSequence.current
    setFileStatus({kind:'reading'})
    const result = await readWorkCalendar(file)
    if (seq !== fileSequence.current) return
    if (typeof result === 'string') setFileStatus({kind:'error', message:result})
    else {
      setDraft(fields(result))
      clearConfirmation()
      setFileStatus({kind:'done', message:'已加入草稿 · ' + file.name})
    }
  }
  const details = <>
    <label className="field">任务名称<input name="name" required maxLength={64} defaultValue={seed?.name} placeholder="例如，每周政策核对"/></label>
    <label className="field">数字员工<select name="employeeId" required defaultValue={seed?.employeeId}>
      {data.employees.map(e => <option value={e.id} key={e.id}>{e.name}</option>)}
    </select></label>
    <label className="field">要问的问题<textarea name="prompt" required rows={3} maxLength={4000} defaultValue={seed?.prompt}
      placeholder="每次单独提问，不携带其他私聊内容"/></label>
  </>
  const comparisonStatus = comparisonRead === 'failed' ? '暂时无法核对执行预览，已保留新草稿。'
    : comparisonRead === 'checking' && oldId ? '正在核对旧任务…'
      : oldUnavailable ? '原任务日历已不可用，可重新选择。' : ''
  return <Modal title="新建定时任务" busy={busy} close={() => pending ? confirm(!confirming) : close()}>
    {pending && <PendingNotice status={pending} tasks={panel.tasks} refresh={refreshList}
      discard={close} confirming={confirming} confirm={confirm}/>}
    <form className="schedule-create" onSubmit={(event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      if (valid && !busy && !pending) submit({...Object.fromEntries(new FormData(event.currentTarget)),
        ...(calendar && {calendar}), ...(requiresReview && {confirmed})}, requiresReview ? next =>
        reviewAt(next.now, visibleCalendars(next).find(task => task.id === oldId)).key === reviewKey : undefined)
    }}>
      <fieldset disabled={!!pending || busy}>
      {seedUnavailable && <p className="warning" role="alert">原任务的数字员工当前不可用，请重新核对咨询授权。</p>}
      {!calendarFirst && details}
      <div className="schedule-rule">
        <label className="field">重复周期<select name="repeat" value={rule.repeat}
          onChange={e => {
            if (fileStatus?.kind === 'reading') {
              fileSequence.current++
              setFileStatus(undefined)
            }
            clearConfirmation()
            const repeat = e.target.value as Calendar['repeat']
            if (cron) cronDraft.current = rule.time
            else clockDraft.current = rule.time
            setRule({...rule, repeat, time: repeat === 'cron' ? cronDraft.current : clockDraft.current})
          }}>
          {Object.entries(repeats).map(([id, title]) => <option key={id} value={id}>{title}</option>)}
        </select></label>
        {cron ? <label className="field">Cron 表达式（北京时间）
          <input type="text" name="time" required value={rule.time} autoComplete="off" spellCheck={false}
            onChange={e => {clearConfirmation(); setRule({...rule, time: e.target.value})}}/></label>
          : <label className="field">北京时间<input type="time" name="time" required value={rule.time}
          onChange={e => {clearConfirmation(); setRule({...rule, time: e.target.value})}}/></label>}
      </div>
      {cron && <>
        <p className="muted">分钟　小时　日　月　星期（周日为 0 或 7）。日和星期都限定时，满足任一即可。仅 * 表示不限，*/1 算限定。<br/>
          例如 0,30 9-10 * * 1-5 表示周一至周五上午 9 点到 10 点半，每半小时一次。支持 */15 等步长。</p>
        <CronSummary time={rule.time} online={data.session.mode === 'dsh'}/>
        {comparisonRead === 'failed' && !pending && <p role="alert" className="warning">
          暂时无法核对执行预览，已保留新草稿。<button type="button" className="text-btn" onClick={reloadComparison}>重新核对</button>
        </p>}
      </>}
      {rule.repeat === 'once' && <label className="field">执行日期<input type="date" name="date" required
        min={beijing(now).slice(0, 10)} value={rule.date} onChange={e => setRule({...rule, date: e.target.value})}/></label>}
      {custom && <fieldset className="schedule-calendar">
        <legend>工作日历</legend>
        {!pending && <p className="schedule-draft-boundary">只更新新任务草稿，原任务照常使用原日历。保存后暂停。</p>}
        <div className="schedule-calendar-sources">
          <label className="field">选择原计划
            <select value={oldUnavailable || comparisonRead === 'failed' ? '' : oldId}
              aria-describedby={comparisonStatus ? comparisonId : undefined} onChange={e => {
                clearConfirmation()
                setOldId(e.target.value)
                if (e.target.value) reloadComparison()
              }}>
              <option value="">{saved.length && comparisonRead !== 'failed' ? '选择本人任务（可选）' : '暂无可用旧任务'}</option>
              {comparisonRead !== 'failed' && saved.map(task => <option key={task.id} value={task.id}>
                {task.name} · {task.calendar.version} · {rangeText(task.calendar)}
              </option>)}
            </select>
          </label>
          <label className="field">导入新日历
            <input type="file" accept=".json,application/json" aria-describedby={fileId} onChange={event => {
              const file = event.currentTarget.files?.[0]
              event.currentTarget.value = ''
              if (file) void importFile(file)
            }}/>
          </label>
        </div>
        <p id={fileId} className={fileStatus?.kind === 'error' ? 'warning' : 'schedule-file-status'} aria-live="polite">
          {fileStatus?.kind === 'reading' ? '正在读取日历…' : fileStatus?.kind === 'done' ? fileStatus.message
            : fileStatus?.kind === 'error' ? fileStatus.message + ' 已保留草稿。' : 'UTF-8 JSON，最多 128 KiB，仅在本机读取。'}
        </p>
        {comparisonStatus && <p id={comparisonId} className="schedule-file-status" role="status">{comparisonStatus}
          {comparisonRead === 'failed' && <> <button type="button" className="text-btn" onClick={reloadComparison}>重新核对预览</button></>}
          {oldUnavailable && <> <button type="button" className="text-btn" onClick={() => setOldId('')}>仅核对新草稿</button></>}
        </p>}
        {old && calendar && timeValid ? <Comparison prior={old} draft={calendar} rule={rule} now={now} oldSlots={oldSlots} newSlots={slots}/>
          : calendar && <section className="schedule-impact" aria-label="新草稿执行预览">
            <h3>未来五次执行 · 北京时间</h3>
            {timeValid ? <>
              {!!slots.length && slotsList(slots, {...rule, calendar})}
              {slots.length < 5 && <p role="status" className="schedule-baseline">{shortPreview(calendar, slots, now)}。</p>}
            </> : <p className="warning">请输入有效的北京时间。</p>}
          </section>}
        <details open={!calendarFirst} className="schedule-calendar-editor">
          <summary>{calendar ? `编辑新日历 · ${calendar.version} · ${rangeText(calendar)}` : '手动填写日历'}</summary>
          <p className="muted">默认周一至周五上班。系统不自动同步节假日，有效期结束后停止自动执行。</p>
          {saved.length > 0 && comparisonRead === 'ready' && <label className="field">复用本人任务的日历
            <select value="" onChange={e => {
              const current = saved.find(t => t.id === e.target.value)?.calendar
              if (current) updateDraft(fields(current))
            }}>
              <option value="">选择要复制的日历</option>
              {saved.map(t => <option key={t.id} value={t.id}>{t.calendar.version} · {t.name}</option>)}
            </select>
          </label>}
          <label className="field">日历版本<input value={draft.version} placeholder="例如，集团排班第二版"
            required maxLength={48} onChange={e => updateDraft({...draft, version:e.target.value})}/></label>
          <div className="schedule-rule">
            <label className="field">生效日期<input type="date" required value={draft.start}
              onChange={e => updateDraft({...draft, start:e.target.value})}/></label>
            <label className="field">截止日期<input type="date" required value={draft.end}
              onChange={e => updateDraft({...draft, end:e.target.value})}/></label>
          </div>
          <p className="muted">日期格式为 YYYY-MM-DD，可用逗号、空格或换行分隔。无调整时留空。</p>
          <label className="field">休息日期<textarea rows={2} value={draft.rest} maxLength={12000}
            onChange={e => updateDraft({...draft, rest:e.target.value})}/></label>
          <label className="field">补班日期<textarea rows={2} value={draft.extra} maxLength={12000}
            onChange={e => updateDraft({...draft, extra:e.target.value})}/></label>
          {typeof checked === 'string' && <p className="warning" role="status">{checked}</p>}
        </details>
      </fieldset>}
      {calendarFirst && details}
      {pending && <p className="muted">草稿中的预计时间不能证明任务已保存或已启用。</p>}
      {!custom && <>
        {!pending && (!cron || !!slots.length) && <p className={slots.length ? 'muted' : 'warning'} aria-live="polite">
          {slots.length ? '若现在启用，预计按以下北京时间执行。保存后默认暂停。' : '请选择未来的有效时间。'}
        </p>}
        {!!slots.length && slotsList(slots, rule)}
      </>}
      {!pending && requiresReview && reviewChanged && <p role="status" className="warning">请再次核对执行预览后保存。</p>}
      {(calendar || cron) && !!slots.length && <label className="schedule-confirm">
        <input type="checkbox" required checked={confirmed} disabled={!reviewKey || fileStatus?.kind === 'reading'}
          onChange={e => {setConfirmation(e.target.checked ? reviewKey : undefined); setReviewChanged(false)}}/>
        {cron ? '已核对未来五次、执行频次和费用风险。保存后保持暂停。' : old ? '已核对新旧执行差异、有效期和调休日期。' : '已核对新草稿的执行时间、有效期和调休日期。'}
      </label>}
      {!pending && custom && (seed || old) && <p className="muted">启用新任务前，请确认旧任务已停止并核对在途记录。</p>}
      {rule.repeat === 'weekdays' && <p className="muted">周一至周五均执行，不按节假日和调休调整。</p>}
      {error && <p role="alert" className="warning">{error}</p>}
      {!pending && <div className="modal-foot">
        <button type="button" className="secondary" onClick={close}>取消</button>
        <button className="primary" disabled={!valid}>{busy ? '保存中…' : requiresReview ? '保存为暂停任务' : '保存任务'}</button>
      </div>}
      </fieldset>
    </form>
  </Modal>
}

function explain(action: Command, online: boolean) {
  const notice = online ? '将通过获准的远程模型 API 提问，可能产生费用。' : '使用工作区资料检索，不调用模型。'
  switch (action) {
    case 'enable': return '从下一个计划时间开始执行，退出登录后仍可运行。' + notice
    case 'pause': return '停止后续触发，并要求停止正在进行的回答。已经发出的请求无法撤回。'
    case 'trial': return '忽略计划时间与休息日，立即生成一条新私聊。同一分钟内试跑和定时触发只执行一次。' + notice
    case 'review': return '请逐条检查私聊和模型调用记录。确认会将本任务全部待核对记录标为已核对，不改变已停止记录。任务仍暂停，不会自动重试。'
    case 'remove': return '删除任务和对应的执行记录。已有私聊将保留，此操作不可撤销。'
  }
}

function recordsId(taskId: string) {
  return 'schedule-records-' + taskId
}

function inspectRecords(taskId: string, runId: string) {
  const records = document.getElementById(recordsId(taskId)) as HTMLDetailsElement | null
  if (!records) return
  records.open = true
  document.getElementById('schedule-run-' + runId)?.focus()
}

function RunLookup({panel, select}: {panel: SchedulePanel; select: (id?: string) => void}) {
  const [query, setQuery] = useState('')
  const needle = query.trim()
  const matches = needle ? panel.tasks.flatMap(task => task.runs
    .filter(run => run.id.includes(needle)).map(run => ({task, run}))) : []
  return <section className="schedule-lookup" aria-label="执行编号查找">
    <label>查找执行编号
      <input type="search" autoComplete="off" spellCheck={false} placeholder="输入完整或部分编号"
        value={query} onChange={event => { setQuery(event.target.value); select() }}/>
    </label>
    <p className="caption" aria-live="polite">{needle && (matches.length
      ? `找到 ${matches.length} 条，选择一条查看原记录。`
      : '未找到匹配记录。')}仅查每项任务最近 {recentRunLimit} 条，北京时间。</p>
    {!!matches.length && <ul aria-label="匹配的执行记录">
      {matches.map(({task, run}) => <li key={run.id}>
        <button type="button" id={'schedule-match-' + run.id} onClick={() => {
          select(run.id)
          inspectRecords(task.id, run.id)
        }}>
          <strong>{task.name}</strong>
          <span>任务编号 {task.id}</span>
          <span>{beijing(run.slot)} · {run.kind === 'auto' ? '定时' : '试跑'} · {state[run.state]}</span>
          <span>执行编号 {run.id}</span>
        </button>
      </li>)}
    </ul>}
  </section>
}

function RunThread({run, available, openThread}: {run: Run; available: boolean; openThread: Props['openThread']}) {
  if (run.chatId && available) {
    const id = run.chatId
    return <button className="text-btn" onClick={() => openThread(id)}>查看私聊</button>
  }
  if (run.state === 'running') return null
  const help = run.state === 'missed' ? '本次未执行，没有私聊。'
    : !available || run.state === 'done' ? '当前无权查看原私聊，或私聊已不可用。'
      : '这条记录没有可打开的私聊。请到对话工作台和调用记录核对是否已生成。'
  return <span className="caption">{help}</span>
}

// 只解释账本已有的固定原因。未知文案不直接带入查账信息。
function diagnosis(run: Run) {
  if (run.state === 'missed') {
    if (run.reason === '上次执行尚未完成，本次跳过。') return '上次执行尚未完成，本次跳过。请核对前一次记录。'
    if (run.reason === '日历或执行时间异常，已暂停。') return '日历或执行时间异常，已暂停。请核对日历和计划时间。'
    if (run.reason === '已错过执行时间，未补跑。') return '已错过执行时间，未补跑。请核对后续计划。'
    return '本次已跳过，请核对计划和执行记录。'
  }
  if (run.state === 'cancelled') return '已要求停止，仍可能已调用。请先核对私聊和调用记录。'
  const cause = run.reason === '账号、咨询授权或模型已变化，请核对权限和模型。授权或路由变更后请新建任务。'
    ? '请一并核对账号、咨询授权和模型。'
    : run.reason === '执行中断，结果未知。请核对私聊和调用记录。' ? '执行中断。' : ''
  if (run.state === 'checked') return cause + '当时结果未确认，已完成人工核对。'
  return cause + '结果未知，可能已调用。先查私聊和调用记录，查清前请勿重试。'
}

function ScheduleAttention({panel, data, review, renew, openThread}: Pick<Props, 'data' | 'openThread'> & {
  panel: SchedulePanel; review: (task: Schedule) => void; renew: (task: Schedule) => void
}) {
  const available = new Set(data.employees.map(employee => employee.id))
  const groups = [
    {label: '待核对', hint: '可能已调用，优先查账。', empty: '当前没有待核对记录。'},
    {label: '错过执行', hint: '已确定跳过，不会补跑。', empty: '没有仅需检查跳过记录的任务。'},
    {label: '当前不可咨询', hint: '请联系负责人核对授权。', empty: '没有其他不可咨询的任务。'},
    {label: '日历即将到期', hint: '含今天及未来 ' + calendarNoticeDays + ' 个自然日。', empty: '没有其他临期任务。'},
  ]
  const items = panel.tasks.map(task => {
    const runs = task.runs.filter(run => ['review', 'cancelled', 'missed'].includes(run.state))
      .sort((a, b) => Number(a.state === 'missed') - Number(b.state === 'missed') || b.slot - a.slot)
    const canConsult = available.has(task.employeeId)
    const cutoff = task.calendar && upcomingCalendarCutoff(task.calendar, panel.now)
    const priority = runs.length ? (runs[0].state === 'missed' ? 1 : 0) : !canConsult ? 2 : cutoff ? 3 : -1
    return {task, runs, canConsult, cutoff, priority}
  }).sort((a, b) => (b.runs[0]?.slot ?? 0) - (a.runs[0]?.slot ?? 0)
    || (a.cutoff ?? Number.MAX_SAFE_INTEGER) - (b.cutoff ?? Number.MAX_SAFE_INTEGER))

  return <section className="schedule-attention" aria-labelledby="schedule-attention-title">
    <h2 id="schedule-attention-title">执行关注</h2>
    <p className="muted">每项任务最近 {recentRunLimit} 条记录，按最高优先级列一次。所有时间均为北京时间。人工查账请提供执行编号和时间。</p>
    <div className="schedule-attention-groups">
      {groups.map(({label, hint, empty}, index) => {
        const tasks = items.filter(item => item.priority === index)
        if (!tasks.length && index === 2) return null
        return <section key={label} className="schedule-attention-group">
          <h3>{label} <span className="caption">{tasks.length} 项</span></h3>
          <p className="muted">{hint}</p>
          {tasks.length ? <ul aria-label={label}>{tasks.map(({task, runs, canConsult, cutoff}) => {
            const uncertain = runs.filter(run => run.state !== 'missed').length
            const record = (run: Run) => <div key={run.id} className="schedule-diagnosis">
              <time dateTime={new Date(run.slot).toISOString()}>{beijing(run.slot)} · {run.kind === 'auto' ? '定时' : '试跑'} · {state[run.state]}</time>
              <p>{diagnosis(run)}</p>
              <span className="caption">执行编号 {run.id}</span>
              <div className="schedule-attention-actions">
                <RunThread run={run} available={canConsult} openThread={openThread}/>
                <button className="text-btn" onClick={() => inspectRecords(task.id, run.id)}>查看执行记录</button>
              </div>
            </div>
            return <li key={task.id}>
              <strong>{task.name}</strong>
              {!canConsult && <p>当前不可咨询该数字员工，请联系负责人核对员工状态与授权。</p>}
              {!!runs.length && <>
                <p>可能已调用 {uncertain} 次 · 已跳过 {runs.length - uncertain} 次</p>
                {record(runs[0])}
                {runs.length > 1 && <details>
                  <summary>其余 {runs.length - 1} 条异常</summary>
                  {runs.slice(1).map(record)}
                </details>}
                {runs.some(run => run.state === 'review') &&
                  <button className="secondary" onClick={() => review(task)}>核对结果</button>}
              </>}
              {cutoff && task.calendar && <>
                <time dateTime={new Date(cutoff).toISOString()}>{beijing(cutoff)} 失效</time>
                <p>{task.calendar.version}有效至 {task.calendar.end}，此后停止按该日历排程。</p>
                {canConsult && <button className="text-btn" onClick={() => renew(task)}>复制日历新建</button>}
              </>}
            </li>
          })}</ul> : <p className="muted">{empty}</p>}
        </section>
      })}
    </div>
  </section>
}

function scheduleStatus(task: Schedule) {
  if (task.runs.some(run => run.state === 'review')) return '待核对'
  if (task.runs.some(run => run.state === 'running')) return '执行中'
  return task.nextAt === null ? '已暂停' : '已启用'
}

// 创建响应仅含当前列表，不含可定位本次写入的任务标识。
function checkedPanel(panel: SchedulePanel) {
  const text = (value: unknown) => typeof value === 'string' && !!value.trim()
  // 原记录与返回入口都按执行编号定位，跨任务也必须唯一。
  const taskIds = new Set<string>()
  const runIds = new Set<string>()
  function uniqueId(ids: Set<string>, id: string) {
    if (!text(id) || ids.has(id)) return false
    ids.add(id)
    return true
  }
  const instant = (value: number) => Number.isSafeInteger(value) &&
    value >= Date.parse('0000-01-01T00:00:00+08:00') && value <= Date.parse('9999-12-31T23:59:59.999+08:00')
  if (!instant(panel?.now) || !Array.isArray(panel.tasks) || !panel.tasks.every(t =>
    t && uniqueId(taskIds, t.id) && text(t.name) && text(t.employeeId) && text(t.prompt) &&
    text(t.repeat) && Object.hasOwn(repeats, t.repeat) && text(t.time) &&
    (t.repeat === 'cron' ? canonicalCron(t.time) : /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(t.time)) &&
    Number.isSafeInteger(t.version) && t.version > 0 &&
    (t.nextAt === null || instant(t.nextAt)) &&
    (t.repeat !== 'once' || text(t.date) && nextAfter(t, -Infinity) !== null) &&
    (t.repeat === 'workdays' ? typeof workCalendar(t.calendar) !== 'string' : t.calendar === undefined) &&
    Array.isArray(t.runs) && t.runs.every(r => r && uniqueId(runIds, r.id) && instant(r.slot) &&
      text(r.state) && Object.hasOwn(state, r.state) && (r.kind === 'auto' || r.kind === 'trial' && consistentTrial(r)) &&
      (r.reason === null || text(r.reason)) && (r.chatId === null || text(r.chatId)))
  )) throw new Error('任务列表不完整，请重新刷新。')
  return panel
}

type Trial = {taskId: string; requestId: string; runId?: string; running?: boolean}

export type TrialFeedback = {
  scope: string
  trials: Trial[]
  done?: {taskId: string; runId: string; restore?: {requestId: string}}
}
export type TrialFeedbackProps = {value?: TrialFeedback; remember: (value?: TrialFeedback) => void}

function consistentTrial(run: Run) {
  // 成功私聊可能已被权限过滤。其他状态不会写入私聊编号。
  if (run.state === 'done') return run.reason === null
  if (run.chatId !== null || run.state === 'missed') return false
  return run.state === 'running' ? run.reason === null : run.reason !== null
}

async function trialPanel(trial: Trial | string, lookup: boolean) {
  const requestId = typeof trial === 'string' ? trial : trial.requestId
  const base = typeof trial === 'string' ? '/schedules' : '/schedules/' + encodeURIComponent(trial.taskId)
  let timer: number | undefined
  try {
    const next = checkedPanel(await Promise.race([
      lookup || typeof trial === 'string' ? api.request<SchedulePanel>(base + '/trial-receipts/' + encodeURIComponent(requestId))
        : api.request<SchedulePanel>(base + '/trial', 'POST', {requestId: trial.requestId}),
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new Error('等待超时')), lookup ? 10_000 : 150_000)
      }),
    ]))
    const receipt = next.trialReceipt
    const task = next.tasks.find(t => t.id === receipt?.taskId)
    // checkedPanel 已保证整个面板的执行编号唯一。首次核对后还要固定执行编号。
    const matches = typeof trial === 'string' || receipt?.taskId === trial.taskId && (!trial.runId || receipt.runId === trial.runId)
    const run = receipt && matches && receipt.requestId === requestId && task && task.runs.length <= recentRunLimit
      ? task.runs.find(r => r.id === receipt.runId && r.kind === 'trial') : undefined
    return {next, run}
  } finally { window.clearTimeout(timer) }
}

type LookupResult = {taskId: string; runId: string} | 'invalid' | 'unknown'

function TrialResult({result, panel, data, openThread}: Pick<Props, 'data' | 'openThread'> & {
  result?: LookupResult; panel: SchedulePanel
}) {
  if (!result) return null
  if (result === 'invalid') return <>请输入完整的试跑请求编号，只含英文字母、数字和短横线，最多 80 位。</>
  const task = result !== 'unknown' ? panel.tasks.find(t => t.id === result.taskId) : undefined
  const run = result !== 'unknown' && task && task.runs.length <= recentRunLimit
    ? task.runs.find(r => r.id === result.runId && r.kind === 'trial') : undefined
  if (!task || !run) return <p className="warning">未确认唯一试跑记录，可能已计费，请勿重发。请凭请求编号联系负责人核对调用记录。</p>
  return <div className={run.state === 'done' ? 'schedule-notice' : 'warning'}>
    <strong>{task.name}</strong> · 任务编号 {task.id} · {beijing(run.slot)} · {state[run.state]} · 执行编号 {run.id}{' '}
    <RunThread run={run} available={data.employees.some(e => e.id === task.employeeId)} openThread={openThread}/>
    <button type="button" className="text-btn" onClick={() => inspectRecords(task.id, run.id)}>定位执行记录</button>
    {run.state !== 'done' && <p>可能已计费，请勿重发。请核对私聊和调用记录。</p>}
  </div>
}

const accessWarning = '会话或咨询权限已变化，请核对权限后重新进入定时任务。'
export function SchedulesPage(props: Props) {
  const {session, employees} = props.data
  const scope = JSON.stringify([session.organization, session.userId, session.csrf, session.revision,
    employees.map(e => [e.id, e.accessVersion]).sort()])
  const [local, save] = useState<TrialFeedback>()
  const {value, remember} = props.trialFeedback ?? {value: local, remember: save}
  const previous = useRef(scope)
  const mismatch = !!value && value.scope !== scope
  useLayoutEffect(() => {
    previous.current = scope
    if (mismatch) remember(undefined)
  }, [scope, mismatch, remember])
  return <ScheduleList key={scope} {...props} changed={previous.current !== scope || mismatch}
    scope={scope} feedback={mismatch ? undefined : value} remember={remember}/>
}

function ScheduleList({data, refresh, openThread, changed, scope, feedback, remember}: Props & {
  changed: boolean; scope: string; feedback?: TrialFeedback; remember: TrialFeedbackProps['remember']
}) {
  const [panel, setPanel] = useState<SchedulePanel>()
  const [query, setQuery] = useState('')
  const [result, setResult] = useState<LookupResult>()
  const [looking, setLooking] = useState(false)
  const inputVersion = useRef(0)
  const previousMatch = useRef<SchedulePanel['trialReceipt']>(undefined)
  const [selectedRun, selectRun] = useState<string>()
  useLayoutEffect(() => {
    if (selectedRun && !document.getElementById('schedule-match-' + selectedRun)) selectRun(undefined)
  }, [panel, selectedRun])
  const [comparisonRead, setComparisonRead] = useState<ComparisonRead>('checking')
  const [busy, setBusy] = useState(false)
  const [edit, setEdit] = useState<Edit>()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [receipt, setReceipt] = useState(false)
  const [pending, setPending] = useState<PendingSave>()
  const [accessChanged, setAccessChanged] = useState(changed)
  const trials = feedback?.trials ?? []
  const done = feedback?.done
  const confirmed = done && panel?.tasks.find(task => task.id === done.taskId)?.runs.some(run =>
    run.id === done.runId && run.kind === 'trial' && run.state === 'done' && consistentTrial(run))
  const success = confirmed ? '本次试跑回答已生成 · 执行编号 ' + done.runId : ''
  const focusWarning = useRef(false)
  const [checkingTrial, setCheckingTrial] = useState(false)
  const accessAlert = useRef<HTMLParagraphElement>(null)
  const trialWarning = useRef<HTMLParagraphElement>(null)
  const reviewNotice = useRef<HTMLParagraphElement>(null)
  const stamp = useRef(0)
  const sending = useRef(false)
  useLayoutEffect(() => () => { stamp.current++ }, [])
  function lostAccess(err: unknown) {
    if (!api.needsLogin(err) && !(err instanceof api.ApiError &&
        (err.status === 401 || err.status === 403 || ['FORBIDDEN', 'NOT_FOUND'].includes(err.code)))) return false
    show()
    setPanel(undefined)
    remember(undefined)
    setAccessChanged(true)
    return true
  }
  async function load(checkComparison = false) {
    if (edit && edit.action !== 'create' || sending.current) return
    if (pending) setPending('loading')
    if (checkComparison) setComparisonRead('checking')
    const seq = ++stamp.current
    try {
      const next = checkedPanel(await api.request<SchedulePanel>('/schedules'))
      if (seq === stamp.current) {
        if (pending) setPending('ready')
        setPanel(next)
        setComparisonRead('ready')
        if (!edit) setError('')
      }
    } catch (err) {
      if (seq === stamp.current && !lostAccess(err)) {
        if (pending) return setPending('failed')
        setComparisonRead('failed')
        if (!edit) {
          setPanel(undefined)
          setError(reason(err))
        }
      }
    }
  }
  // 待核提示会在布局阶段聚焦，须在这之前撤下旧表单的自动刷新监听。
  useLayoutEffect(() => {
    if (pending || edit && edit.action !== 'create') return
    void load(!!edit)
    const onVisible = () => { if (!document.hidden) void load() }
    const timer = window.setInterval(onVisible, 15_000)
    window.addEventListener('focus', onVisible)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', onVisible)
      document.removeEventListener('visibilitychange', onVisible)
      stamp.current++
    }
  }, [edit, !!pending])
  useEffect(() => {
    if (notice === reviewedNotice || notice.startsWith('本次试跑') || receipt) reviewNotice.current?.focus()
  }, [notice, receipt])
  useEffect(() => {
    if (focusWarning.current && trialWarning.current) {
      focusWarning.current = false
      trialWarning.current.focus()
    }
    // 重挂后等新面板印证。用户在等待期间已经操作其他控件时，保留其焦点。
    if (!done || !panel) return
    const {taskId, runId, restore} = done
    if (!confirmed) {
      remember({scope, trials: restore ? [{taskId, requestId: restore.requestId, runId}, ...trials] : trials})
    } else if (restore) {
      if (document.activeElement === document.body) reviewNotice.current?.focus()
      remember({scope, trials, done: {taskId, runId}})
    }
  }, [feedback, panel])
  useEffect(() => { if (accessChanged) accessAlert.current?.focus() }, [accessChanged])
  function show(next?: Edit) {
    setResult(undefined)
    previousMatch.current = undefined
    setQuery('')
    stamp.current++
    setError('')
    setNotice('')
    setReceipt(false)
    setPending(undefined)
    setAccessChanged(false)
    if (next && done) remember({scope, trials})
    if (next?.action === 'create') setComparisonRead('checking')
    setEdit(next)
  }
  function action(command: Command, task: Schedule) {
    show({action: command, task, key: crypto.randomUUID()})
  }
  async function findTrial(event: FormEvent) {
    event.preventDefault()
    if (sending.current) return
    const requestId = query.trim()
    if (!/^[a-z0-9-]{1,80}$/i.test(requestId)) return setResult('invalid')
    const version = inputVersion.current
    const seq = ++stamp.current
    sending.current = true
    setBusy(true)
    setLooking(true)
    setResult(undefined)
    try {
      const {next, run} = await trialPanel(requestId, true)
      if (seq !== stamp.current || version !== inputVersion.current) return
      const receipt = next.trialReceipt
      const known = trials.filter(t => t.requestId === requestId)
      if (previousMatch.current) known.push(previousMatch.current)
      if (!receipt || !run || known.some(t => t.taskId !== receipt.taskId || t.runId && t.runId !== run.id)) {
        if (!receipt) setPanel(next)
        setResult('unknown')
        return
      }
      setPanel(next)
      previousMatch.current = receipt
      setResult({taskId: receipt.taskId, runId: run.id})
    } catch (err) {
      if (seq !== stamp.current) return
      if (!(err instanceof api.ApiError && err.status === 404) && lostAccess(err)) return
      if (version === inputVersion.current) setResult('unknown')
    } finally {
      sending.current = false
      setBusy(false)
      setLooking(false)
    }
  }
  async function trialRequest(trial: Trial, lookup: boolean) {
    if (sending.current) return
    sending.current = true
    const seq = ++stamp.current
    setBusy(true)
    setCheckingTrial(lookup)
    const others = trials.filter(item => item.taskId !== trial.taskId)
    // 提交期间若锁屏，重挂后只能按原号查账。
    if (!lookup) remember({scope, trials: [trial, ...others]})
    function unconfirmed(item: Trial) {
      focusWarning.current = true
      remember({scope, trials: [item, ...others]})
    }
    try {
      const {next, run} = await trialPanel(trial, lookup)
      if (seq !== stamp.current) return
      show()
      setPanel(next)
      if (!run || run.state === 'running') {
        unconfirmed({...trial, runId: run?.id ?? trial.runId, running: !!run})
        return
      }
      if (run.state === 'done') {
        remember({scope, trials: others, done: {
          taskId: trial.taskId, runId: run.id, restore: {requestId: trial.requestId},
        }})
        refresh()
        return
      }
      remember({scope, trials: others})
      setNotice('本次试跑' + state[run.state] + ' · 执行编号 ' + run.id +
        (run.state === 'review' || run.state === 'cancelled' ? '。可能已计费，请核对私聊和调用记录，勿重发。' : ''))
    } catch (err) {
      if (seq !== stamp.current) return
      // 旧版按原号查账可能返回单任务 404，不应清除其他任务的待核请求。
      if (err instanceof api.ApiError && err.status === 404 && err.code === 'NOT_FOUND') {
        setPanel(current => current && {...current, tasks: current.tasks.filter(t => t.id !== trial.taskId)})
      } else if (lostAccess(err)) return
      if (!lookup && err instanceof api.ApiError && (
        err.status === 400 && err.code === 'INVALID_SCHEDULE' ||
        err.status === 409 && err.code === 'SCHEDULE_CONFLICT')) {
        remember({scope, trials: others})
        setError(reason(err))
        return
      }
      show()
      if (!panel) setError('任务列表暂不可用，请刷新。')
      unconfirmed({...trial, running: false})
    } finally {
      sending.current = false
      setCheckingTrial(false)
      setBusy(false)
    }
  }
  async function submit(form?: Record<string, unknown>, check?: (next: SchedulePanel) => boolean) {
    if (!edit || sending.current || pending) return
    if (edit.action === 'trial')
      return trialRequest({taskId: edit.task.id, requestId: edit.key}, false)
    sending.current = true
    const seq = ++stamp.current
    setBusy(true)
    const path = edit.action === 'create' ? '' : '/' + edit.task.id + '/' + edit.action
    const body = edit.action === 'create' ? {...form, requestId: edit.key}
      : {version: edit.task.version}
    try {
      if (check) {
        let latest: SchedulePanel
        try {
          latest = checkedPanel(await api.request<SchedulePanel>('/schedules'))
          if (seq !== stamp.current) return
        } catch (err) {
          if (seq !== stamp.current || lostAccess(err)) return
          setComparisonRead('failed')
          return
        }
        setPanel(latest)
        setComparisonRead('ready')
        if (!check(latest)) return
      }
      setError('')
      const next = await api.request<SchedulePanel>('/schedules' + path, 'POST', body)
      if (seq !== stamp.current) return
      if (edit.action === 'create') checkedPanel(next)
      setPanel(next)
      show()
      if (edit.action === 'review') setNotice(reviewedNotice)
      else if (edit.action === 'create') setReceipt(true)
      else setNotice('已更新任务。')
    } catch (err) {
      if (seq !== stamp.current) return
      if (edit.action === 'create') {
        if (lostAccess(err)) return
        const rejected = err instanceof api.ApiError && (
          err.status === 400 && ['INVALID_INPUT', 'INVALID_SCHEDULE'].includes(err.code) ||
          err.status === 409 && err.code === 'SCHEDULE_CONFLICT')
        if (!rejected) {
          setPending('unknown')
          return
        }
      }
      setError(reason(err))
    }
    finally { setBusy(false); sending.current = false }
  }

  return <div className="schedule-list">
    <div className="section-head">
      <h1>定时任务</h1>
      <div className="schedule-controls">
        <button className="text-btn" onClick={() => void load()}><Glyph name="refresh" size={16}/>刷新</button>
        <button className="secondary" disabled={!panel || !data.employees.length}
          onClick={() => show({action: 'create', key: crypto.randomUUID(), calendarFirst: true})}>核对调休日历</button>
        <button className="primary" disabled={!panel || !data.employees.length} onClick={() => show({action: 'create', key: crypto.randomUUID()})}>
          <Glyph name="add" size={16}/>新建任务
        </button>
      </div>
    </div>
    <p className="muted">按北京时间运行，每次在你的私聊中单独提问。错过的时间不补跑，不向其他人发消息。</p>
    {(success || notice || receipt) && <p role="status" tabIndex={-1} ref={reviewNotice} className="schedule-notice">
      {success || notice || <>保存请求已处理，请核对任务列表。 <button type="button" className="text-btn"
        onClick={() => void load()}>刷新任务列表</button></>}
    </p>}
    {checkingTrial && <Modal title="正在核对试跑记录" busy close={() => {}}>
      <p>只读取原请求的执行记录，最多等待 10 秒。</p>
    </Modal>}
    {(panel || error) && edit?.action !== 'trial' && trials.map((trial, index) => {
      const task = panel?.tasks.find(item => item.id === trial.taskId)
      return <p key={trial.requestId} role="alert" className="warning" tabIndex={-1}
        ref={index === 0 ? trialWarning : undefined}>
        {task && <>{task.name} · </>}本次试跑结果未确认，可能已计费，请勿重发。{task && trial.running && '上次核对时仍在执行。'}
        请求编号 {trial.requestId} {task && trial.runId && <>执行编号 {trial.runId} </>}
        <button className="text-btn" disabled={busy} onClick={() => void trialRequest(trial, true)}>只读核对试跑</button>
        仅核对最近 {recentRunLimit} 条。查不到时，请凭请求编号联系负责人核对调用记录。
      </p>
    })}
    {accessChanged && <p role="alert" className="warning" tabIndex={-1} ref={accessAlert}>{accessWarning}</p>}
    {!edit && error && <p role="alert" className="warning">{error}</p>}
    {!error && !panel && <Status>正在读取任务…</Status>}
    {!panel?.tasks.length && panel && <p className="empty">{data.employees.length
      ? '还没有定时任务。创建后可以先试跑，再启用。' : '请先创建数字员工，或请负责人授予咨询权限。'}</p>}
    {panel && !edit && <>
      <form onSubmit={findTrial} autoComplete="off" className="schedule-controls">
        <div className="schedule-lookup"><label>试跑请求编号<input value={query} placeholder="粘贴完整请求编号" spellCheck={false}
          onChange={event => {
            inputVersion.current++
            previousMatch.current = undefined
            setQuery(event.target.value)
            setResult(undefined)
          }}/></label></div>
        <button className="secondary" disabled={busy || !query.trim()}>按请求编号核对</button>
        <span className="caption">只读核对每项任务最近 {recentRunLimit} 条，不会重发。{panel.tasks.length > 0 && '执行编号请用下方查找。'}</span>
      </form>
      <div aria-live="polite" aria-label="试跑核对结果" role="region">
        {looking ? '正在核对，最多等待 10 秒…' : <TrialResult {...{result, panel, data, openThread}}/>}
      </div>
    </>}
    {!!panel?.tasks.length && <RunLookup panel={panel} select={selectRun}/>}
    {!!panel?.tasks.length && <ScheduleAttention panel={panel} data={data} openThread={openThread}
      review={task => action('review', task)}
      renew={seed => show({action: 'create', seed, key: crypto.randomUUID()})}/>}
    {panel?.tasks.map(task => {
      const running = task.runs.some(run => run.state === 'running')
      const review = task.runs.find(run => run.state === 'review')
      const employee = data.employees.find(e => e.id === task.employeeId)
      const awaitingTrial = trials.some(item => item.taskId === task.id) ||
        done?.taskId === task.id && !confirmed
      const pending = task.nextAt !== null
      const available = nextAfter(task, panel.now)
      return <article key={task.id} className="schedule-card" aria-label={task.name}>
        <div className="schedule-head">
          <h2>{task.name}</h2><span className="mode">{scheduleStatus(task)}</span>
        </div>
        <p className="muted">{employee?.name ?? '数字员工不可用'} · {task.repeat === 'once' ? task.date : repeats[task.repeat]} {task.time}</p>
        {task.repeat === 'cron' && <details className="schedule-records">
          <summary>规则与未来五次计划</summary>
          <CronSummary time={task.time} online={data.session.mode === 'dsh'}/>
          {slotsList(preview(task, panel.now), task)}
        </details>}
        {task.calendar && <details className="schedule-records">
          <summary><Glyph name="down" size={15}/>{task.calendar.version} · {task.calendar.start} 至 {task.calendar.end}</summary>
          <p>休息日期　{task.calendar.rest.join('、') || '无调整'}</p>
          <p>补班日期　{task.calendar.extra.join('、') || '无调整'}</p>
          <p>执行记录均沿用本版日历。有效期结束后停止自动执行。</p>
          {available && slotsList(preview(task, panel.now), task)}
        </details>}
        <p className="schedule-prompt">{task.prompt}</p>
        {pending && <p className="schedule-next">下次执行　{beijing(task.nextAt!)}</p>}
        {review && <p className="warning" role="alert">{diagnosis(review)} 已暂停。</p>}
        <div className="schedule-controls">
          {review ? <button className="secondary" onClick={() => action('review', task)}>核对结果</button> : <>
            {!!employee && !running && !awaitingTrial && <button className="secondary" onClick={() => action('trial', task)}>试跑一次</button>}
            {running || pending ? <button className="secondary" onClick={() => action('pause', task)}>{running ? '停止并暂停' : '暂停'}</button>
              : employee && available ? <button className="primary" onClick={() => action('enable', task)}>启用</button>
                : !available && <span className="caption">{task.repeat === 'workdays'
                  ? '日历内无后续计划，请核对日历后新建任务。' : '单次计划时间已过'}</span>}
            {!pending && !running && <button className="text-btn remove" onClick={() => action('remove', task)}>删除</button>}
          </>}
        </div>
        {task.runs.length > 0 && <details className="schedule-records" id={recordsId(task.id)}>
          <summary><Glyph name="down" size={15}/>执行记录 · 最近一次{state[task.runs[0].state]}</summary>
          {task.runs.map(run => <div className="schedule-run" key={run.id} id={'schedule-run-' + run.id} tabIndex={-1}>
            <time>{beijing(run.slot)}</time>
            <span>{run.kind === 'auto' ? '定时' : '试跑'} · {state[run.state]}</span>
            {selectedRun === run.id && <button type="button" className="text-btn"
              onClick={() => document.getElementById('schedule-match-' + run.id)?.focus()}>返回查找结果</button>}
            <RunThread run={run} available={!!employee} openThread={openThread}/>
            <span>执行编号 {run.id}</span>
            {['missed', 'review', 'cancelled', 'checked'].includes(run.state) && <p>{diagnosis(run)}</p>}
          </div>)}
          {task.runs.length === recentRunLimit && <p className="caption">仅显示最近 {recentRunLimit} 条记录</p>}
        </details>}
      </article>
    })}
    {edit?.action === 'create' && <NewTask data={data} panel={panel!} seed={edit.seed} calendarFirst={edit.calendarFirst}
      pending={pending} refreshList={() => void load()} comparisonRead={comparisonRead} reloadComparison={() => void load(true)}
      submit={submit} busy={busy} error={error} close={() => show()}/>}
    {edit && edit.action !== 'create' && <Modal title={commands[edit.action]} busy={busy} close={() => show()}>
      <strong>{edit.task.name}</strong>
      <p className="muted">{explain(edit.action, data.session.mode === 'dsh')}</p>
      {edit.action === 'enable' && panel && <>
        {edit.task.repeat === 'cron' && <CronSummary time={edit.task.time} online={data.session.mode === 'dsh'}/>}
        {edit.task.calendar && <p>{edit.task.calendar.version} · 截止 {edit.task.calendar.end}</p>}
        {slotsList(preview(edit.task, panel.now), edit.task)}
      </>}
      {error && <p role="alert" className="warning">{error}
        {edit.action === 'review' && ' 请关闭确认框，刷新后查看核对结果。'}
      </p>}
      <div className="modal-foot">
        <button className="secondary" onClick={() => show()}>取消</button>
        <button className={edit.action === 'remove' ? 'danger' : 'primary'} onClick={() => void submit()}>
          {busy ? '处理中…' : commands[edit.action]}
        </button>
      </div>
    </Modal>}
  </div>
}
