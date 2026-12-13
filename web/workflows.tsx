import {Procedures} from './procedure.tsx'
import {useEffect, useRef, useState, type FormEvent} from 'react'
import type {ActionCheck} from '../features.ts'
import type {WorkflowPanel as Panel, WorkflowDetail, WorkflowPreview} from '../workflows/index.ts'
import {compareChange, decodeChange, downloadText, encodeChange, type ChangeLists, type Skill, type Procedure, type Input} from '../workflows/skills.ts'
import * as api from './api.ts'
import {Glyph, Modal, Problem, Status, reason} from './ui.tsx'

type WorkflowPanel = Panel & {canReconcile?: true}
type Program = WorkflowPanel['programs'][number]
type Action = (body: Input) => void
const base = '/workflows'
const presets: Record<Skill, Procedure> = {
  renewal: {title: '合同续签预检', horizon: 45, steps: '核对合同版本和到期日\n复核异常及待补材料\n记录后续跟进人'},
  agreement: {title: '协议书拟稿', steps: '核实双方信息和授权范围\n逐项核对日期、金额与条款\n核对附件及待确认事项'},
  attendance: {title: '考勤核对', steps: '核对考勤区间及日历版本\n逐条核对请假和补卡记录'},
  change: {title: '组织调整核对', steps: '核对调整批次和批准范围\n确认调出及调入组织\n排查重复和遗漏'},
  travel: {title: '用车对账', steps: '核对业务期间和账单版本\n核对单号和差异金额\n检查更正、取消和重复入账'},
  custom: {title: '自定义事项', steps: '核对事实与材料\n复核待审方案'},
}
const descriptions: Record<Skill,string> = {
  renewal: '按到期日和预检窗口列出时间提示与待核事项。',
  agreement: '内部讨论主稿列出拟议条款，内部核对附件收录材料版本、事实和复核清单。两部分合为一份草稿。',
  attendance: '按代号核对应计和实际分钟数，列示工时差异。',
  change: '可逐行核对组织变更，或按批次和稳定项号比对线上、线下清单。',
  travel: '按订单逐一比对业务记录和账单，计算金额差异。',
  custom: '按自定义的清单逐项复核提交的方案。',
}
const formLabels = {
  subject:'事项代号', basis:'材料与版本', facts:'已核实事实', exception:'异常或待核事项',
  partyA:'甲方代号', partyB:'乙方代号', terms:'拟议条款', rows:'原始对照表', proposal:'待审方案',
}
const dateLabel = (kind: Skill) => kind === 'renewal' ? '记录到期日' : kind === 'agreement' ? '拟议日期' : '业务日期'

const state = {pending:'待接手', working:'复核中', approved:'草稿已通过', rejected:'已退回', withdrawn:'已撤回'}
const verbs: Record<string,string> = {submit:'发起复核', claim:'接手', approve:'通过草稿', reject:'退回', download:'读取下载内容',
  reassign:'改派复核人', revise:'修订重提',
  withdraw:'撤回申请', save:'保存草稿', discard:'放弃草稿', publish:'发布', restore:'回退发布', pause:'暂停发起',
  grant:'授予复核资格', revoke:'撤销复核资格', 'admin-granted':'授予流程管理', 'admin-revoked':'撤销流程管理'}
const time = (n: number) => new Date(n).toLocaleString('zh-CN', {hour12: false})
function Timeline({events}: {events: WorkflowPanel['changes']}) {
  return <ol className="wf-log">{events.map((e,i) => <li key={i}><span className="caption">{time(e.at)} · {e.member}</span>
    <div>{verbs[e.action]} {e.note}</div></li>)}</ol>
}

function programDefaults(p: Program) {
  return p.draft ?? p.active ?? p.versions[0] ?? presets[p.key]
}
type Change = {action:'publish' | 'pause'} | {action:'restore'; version:number}
type Settings = {act:Action; finish:(next:WorkflowPanel | undefined, message:string) => void}

async function bounded<T>(request:Promise<T>, timeout = 10000, message = '读取或提交超时') {
  let timer:ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([request, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Error(message)), timeout)
    })])
  } finally {clearTimeout(timer)}
}

function ActionLookup() {
  const [number, edit] = useState('')
  const [checking, wait] = useState(false)
  const [answer, show] = useState<ActionCheck>()
  const [error, fail] = useState('')
  const id = number.trim().toLowerCase()
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!id || checking) return
    wait(true); show(undefined); fail('')
    try {
      const value = await bounded(api.request<ActionCheck>(base + '/reconcile', 'POST', {id}), 15000)
      if (value.id !== id || !Number.isSafeInteger(value.checkedAt) || !Number.isFinite(new Date(value.checkedAt).getTime()) ||
          !(value.state === 'completed' && ['verified','already_completed'].includes(value.result) ||
            value.state === 'review' && ['not_found','conflict','failed','expired'].includes(value.result) &&
            typeof value.nextStep === 'string' && value.nextStep.trim())) throw Error('核对响应不完整')
      show(value)
    } catch (err) {
      fail(err instanceof api.ApiError ? err.message : '未能确认结果。请保留原编号，恢复连接后核对或联系负责人查账。')
    } finally {wait(false)}
  }
  return <form className="wf-card wf-lookup" onSubmit={submit}>
    <div><h2>核对业务动作</h2><p className="muted">回执不明时，用原动作编号查账。只查询结果，不会再次执行。</p></div>
    <div className="wf-row"><label>动作编号<input value={number} disabled={checking} autoComplete="off"
      placeholder="粘贴原动作编号" onKeyDown={event => {
        if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault()
      }} onChange={event => {edit(event.target.value); show(undefined); fail('')}}/></label>
      <button className="primary" disabled={checking || !id}>{checking ? '正在核对…' : '核对结果'}</button></div>
    {error && <p role="alert">{error}</p>}
    {answer && <div role="status">
      <strong>{answer.state === 'completed' ? '已完成 · 回执已确认' : '待核 · 尚未确认完成'}</strong>
      <p>动作编号 {answer.id} · 本次核对 {time(answer.checkedAt)}</p>
      <p>{answer.state === 'completed' ? '无需再次办理。如有疑问，请将编号交给负责人核实。' :
        answer.nextStep + ' 如仍无法确认，请将编号交给负责人核实。'}</p>
    </div>}
  </form>
}

function Impact({p, change, close, finish}: {p:Program; change:Change; close:()=>void; finish:Settings['finish']}) {
  const [busy, wait] = useState(false)
  const [ready, allow] = useState(false)
  const epoch = useRef(0)
  const sending = useRef(false)
  const pause = change.action === 'pause'
  const version = pause ? null : (p.versions[0]?.version ?? 0) + 1
  const target = change.action === 'restore' ? p.versions.find(v => v.version === change.version) :
    pause ? null : p.draft
  const label = pause ? '暂停发起' : (change.action === 'restore' ? '以 v' + change.version + ' 重新发布为' : '发布草稿为') + ' v' + version
  const before = p.active?.steps.split('\n') ?? []
  const after = target?.steps.split('\n') ?? []
  const rows = [
    ['流程名称',p.active?.title,target?.title],
    ...(p.key === 'renewal' ? [['提前预检',p.active && p.active.horizon + ' 天',target && target.horizon + ' 天']] : []),
    ...Array.from({length:Math.max(before.length,after.length)},(_,i)=>['第 ' + (i+1) + ' 项',before[i],after[i]]),
  ]
  // 进入、停留和确认时均重新核对。确认使所有先前的读取失效。
  async function verify(ticket:number) {
    try {
      const next = await bounded(api.request<WorkflowPanel>(base))
      if (ticket !== epoch.current) return false
      const latest = next.programs.find(row => row.key === p.key)
      if (!next.admin || !latest) finish(undefined,'流程管理权限已变化，请重新读取。')
      else if (latest.revision !== p.revision || latest.inProgress !== p.inProgress)
        finish(next,'流程或在办数量已变化，本次未提交。请重新核对影响。')
      else return true
    } catch {
      if (ticket === epoch.current) finish(undefined,'无法核对流程管理权限，本次未提交。请重新读取。')
    }
    return false
  }
  useEffect(() => {
    const ticket = ++epoch.current
    let timer:ReturnType<typeof setTimeout>
    async function refresh() {
      if (ticket !== epoch.current) return
      if (await verify(ticket) && ticket === epoch.current) {
        allow(true)
        timer = setTimeout(refresh,5000)
      }
    }
    void refresh()
    return () => {epoch.current++; clearTimeout(timer)}
  }, [])
  async function confirm() {
    if (!ready || sending.current) return
    sending.current = true
    wait(true)
    const ticket = ++epoch.current
    if (!await verify(ticket) || ticket !== epoch.current) return
    let message = '变更结果未知，请核对当前版本和变更记录，勿重复提交。'
    try {
      const result = await bounded(api.request<{revision:number;version:number|null}>(base,'POST',{
        ...change,key:p.key,revision:p.revision,expectedInProgress:p.inProgress,
      }))
      if (result?.revision === p.revision + 1 && result.version === version)
        message = pause ? '已暂停发起。' : '已发布 v' + version + '。'
    } catch (err) {
      if (err instanceof api.ApiError && err.status && err.status < 500) message = reason(err) + ' 本次未生效，请重新核对。'
    }
    if (ticket !== epoch.current) return
    try {
      const next = await bounded(api.request<WorkflowPanel>(base))
      if (ticket !== epoch.current) return
      const latest = next.programs.find(row => row.key === p.key)
      if (!next.admin || !latest) finish(undefined,'无法确认流程管理权限，请重新读取。')
      else finish(next,message + ' 当前' + (latest.active ? '为 v' + latest.active.version : '未开放') + '。')
    } catch {
      if (ticket === epoch.current) finish(undefined,message + ' 读取最新设置失败，请只刷新核对。')
    }
  }
  return <Modal title={presets[p.key].title + ' · 核对影响'} busy={busy} close={close}>
    <div className="wf-review">
      <strong>{label}{pause && '，不新增版本，保留历史和已有草稿'}</strong>
      <p>新申请和退回重提{pause ? '均暂停，重新发布后才可提交。' : '将使用 v' + version + '。'}
        已提交事项保留原版，{p.inProgress} 项在办（含待改派）继续按原清单办理。</p>
      <p>尚未提交的旧预览不能直接提交，{pause ? '重新开放后' : '请按新版'}重新预览。当前流程未绑定排程。</p>
      <table className="wf-impact">
        <thead><tr><th>核对项</th><th>当前{p.active ? ' v' + p.active.version : '未开放'}</th>
          <th>{pause ? '暂停后未开放' : '目标 v' + version}</th></tr></thead>
        <tbody>{rows.map(([name,a,b]) => <tr key={name}>
          <th scope="row">{name}</th><td>{a ?? '—'}</td>
          <td className={a !== b ? 'wf-changed' : ''}>{b ?? '—'}<small>{a === b ? '相同' : pause ? '停用' : !a ? '新增' : !b ? '移除' : '变更'}</small></td>
        </tr>)}</tbody>
      </table>
      <div className="wf-row"><button className="secondary" onClick={close}>取消</button>
        <button className="primary" disabled={!ready || busy} onClick={confirm}>
          {busy ? '正在核对并提交…' : ready ? '确认' + label : '正在核对最新设置…'}</button></div>
    </div>
  </Modal>
}

function Editor({p, act, finish}: {p:Program} & Settings) {
  const [changeRequest, review] = useState<Change>()
  const current = programDefaults(p)
  const [title, name] = useState(current.title)
  const [steps, edit] = useState(current.steps)
  const [days, change] = useState(String(current.horizon ?? ''))
  const changed = current.steps !== steps || current.title !== title || String(current.horizon ?? '') !== days
  const target = {key: p.key, revision: p.revision}
  function save(e: FormEvent) {
    e.preventDefault()
    act({...target, action: 'save', title, steps, ...(days && {horizon: Number(days)})})
  }
  return <article className="wf-card">
    <div className="wf-row"><h2>{presets[p.key].title}</h2>
      <span className="wf-badge">{p.active ? '已发布 v' + p.active.version : '未开放'}{p.draft && ' · 有草稿'}</span></div>
    <p className="muted">{descriptions[p.key]}</p>
    <form onSubmit={save}>
      <label className="field">流程名称<input required value={title} maxLength={60} onChange={e => name(e.target.value)}/></label>
      {p.key === 'renewal' && <label className="field">提前预检天数
        <input required type="number" min={1} max={365} value={days} onChange={e => change(e.target.value)}/></label>}
      <label className="field">复核清单 · 每行一项，最多 12 项
        <textarea required rows={5} maxLength={1000} value={steps} onChange={e => edit(e.target.value)}/></label>
      <p className="muted">发布后同组织成员可发起。进行中的 {p.inProgress} 项继续按原版本办理。</p>
      <div className="wf-row">
        <button className="secondary" disabled={!!p.draft && !changed}>保存草稿</button>
        {p.draft && <><button type="button" className="primary" disabled={changed}
          onClick={() => review({action:'publish'})}>核对发布影响</button>
          <button type="button" className="text-btn" onClick={() => act({...target, action:'discard'})}>放弃草稿</button></>}
        {p.active && <button type="button" className="text-btn" disabled={changed}
          onClick={() => review({action:'pause'})}>核对暂停影响</button>}
      </div>
    </form>
    {!!p.versions.length && <details><summary>版本记录与回退</summary>
      {p.versions.map(v => <div key={v.version} className="wf-version"><strong>v{v.version} · {v.title}</strong>
        <div className="caption">{v.publisher} · {time(v.published)}{v.restored ? ' · 来自 v' + v.restored : ''}</div>
        {v.horizon && <div>提前 {v.horizon} 天</div>}<p className="prose">{v.steps}</p>
        {v.version !== p.active?.version && <button className="secondary" disabled={changed || !!p.draft}
          onClick={() => review({action:'restore', version:v.version})}>核对回退至 v{v.version} 的影响</button>}
      </div>)}
      {p.draft && <p className="muted">回退前请先发布或放弃已有草稿。</p>}
    </details>}
    {changeRequest && <Impact p={p} change={changeRequest} close={() => review(undefined)}
      finish={(next,message) => {review(undefined); finish(next,message)}}/>}
  </article>
}

function Configure({panel, act, finish}: {panel: WorkflowPanel} & Settings) {
  const [key, choose] = useState<Skill>('renewal')
  const [member, select] = useState('')
  const p = panel.programs.find(row => row.key === key)!
  return <div className="wf-config">
    <Procedures impactPreview={panel.impactPreview} denied={()=>finish(undefined,'草稿不可见或管理权限已变化，请重新读取。')}/>
    <div><label className="field">选择技能<select value={key} onChange={e => choose(e.target.value as Skill)}>
      {panel.programs.map(row => <option key={row.key} value={row.key}>{presets[row.key].title}</option>)}</select></label>
      <Editor p={p} act={act} finish={finish} key={key + ':' + p.revision}/></div>
    <div><article className="wf-card"><h2>复核人员</h2>
      <p className="muted">仅能查看指派给自己的申请。不能审批本人发起的事项。</p>
      <label className="field">同组织成员<select value={member} onChange={e => select(e.target.value)}>
        <option value="">请选择成员</option>
        {panel.people.filter(u => !panel.reviewers.some(r => r.userId === u.userId)).map(u =>
          <option key={u.userId} value={u.userId}>{u.name} · {u.userId}</option>)}</select></label>
      <button className="secondary" disabled={!member} onClick={() => {
        act({action:'grant', userId:member}); select('')
      }}>授予复核资格</button>
      {panel.reviewers.map(r => <div className="wf-row" key={r.grantId}>
        <span>{r.name} · {r.userId}</span>
        <button className="text-btn" onClick={() => act({action:'revoke', userId:r.userId, grantId:r.grantId})}>撤销资格</button>
      </div>)}
      <p className="warning">撤销后原复核权立即失效，重新授权也无法恢复。未决事项可由发起人改派。</p>
    </article>
    <details className="wf-card"><summary>最近 30 次配置变更</summary><Timeline events={panel.changes}/></details></div>
  </div>
}

type PendingFollowup = {body:Input; missing:boolean; conflict?:string}
type Decision = {id:string; action:string; userId:string; confirmed:boolean; current?:WorkflowDetail['state']}
type Receipt = {id:string; original?:string}
function accessLost(err:unknown) {
  return api.needsLogin(err) || err instanceof api.ApiError && [401,403,404].includes(err.status ?? 0)
}
type DialogProps = {recovery?: React.ReactNode; panel: WorkflowPanel; act: Action; busy: boolean; close: () => void; error: string}
// 只标出首尾相同部分之间的变动范围，保留全文与换行。
function changedRange(value:string, other:string) {
  if (!value) return <span className="warning">待填写</span>
  const chars = Array.from(value), peer = Array.from(other)
  const limit = Math.min(chars.length,peer.length)
  let start = 0, end = 0
  while (start < limit && chars[start] === peer[start]) start++
  while (end < limit-start && chars.at(-end-1) === peer.at(-end-1)) end++
  const stop = chars.length-end
  return <>{chars.slice(0,start).join('')}{start < stop && <mark>{chars.slice(start,stop).join('')}</mark>}{chars.slice(stop).join('')}</>
}

function AgreementRevision({previous,input}:{previous:WorkflowDetail; input:Record<string,string>}) {
  const fields = ['subject','partyA','partyB','date','terms','basis','facts'] as const
  const rows = fields.map(field => {
    const before = previous.form?.[field] ?? ''
    const value = input[field] ?? ''
    // 与 prepare 一致，保存的原值已经过校验，日期不做文本转换。
    const after = field === 'date' ? value : value.trim()
    return {field,label:field === 'date' ? dateLabel('agreement') : formLabels[field],before,after}
  })
  const changes = rows.filter(row=>row.before && row.before !== row.after)
  const missing = rows.filter(row=>!row.before)
  const same = rows.filter(row=>row.before && row.before === row.after)
  return <section className="wf-diff wf-agreement" aria-label="协议书修订对照">
    <h3>重提前核对 · 仅供内部讨论</h3>
    <p role="status">已修改 {changes.length} 项，未改动 {same.length} 项{missing.length > 0 && `，无法对照 ${missing.length} 项`}</p>
    {missing.length > 0 && <p className="warning">原表单缺少{missing.map(row=>row.label).join('、')}，无法对照。</p>}
    {changes.length > 0 && <ul className="wf-diff-changes">
      {changes.map(({field,label,before,after})=><li key={field}>
        <h3>{label} · 已修改</h3>
        <dl className="wf-diff-pair">
          <div><dt>原申请</dt><dd>{changedRange(before,after)}</dd></div>
          <div><dt>本次修订</dt><dd>{changedRange(after,before)}</dd></div>
        </dl>
      </li>)}
    </ul>}
    {same.length > 0 && <details><summary>查看未改动的 {same.length} 项</summary>
      <dl>{same.map(({field,label,before})=><div key={field}><dt>{label}</dt><dd>{before}</dd></div>)}</dl>
    </details>}
  </section>
}

type RevisionItem = ReturnType<typeof compareChange>['items'][number]

function ChangeRows({items}:{items:RevisionItem[]}) {
  return <ul className="wf-diff-changes">{items.map(({batch,id,kind,old,next,changes,resolved,added,remaining})=>
    <li key={JSON.stringify([batch,id])}>
      <h3>{batch} · 项号 {id} · {kind}</h3>
      {changes.length > 0 && <p>{changes.join('，')}</p>}
      {added.length > 0 && <p className="warning">新增问题　{added.join('，')}</p>}
      {remaining.length > 0 && <p className="warning">仍待核　{remaining.join('，')}</p>}
      {resolved.length > 0 && <p>问题消除　{resolved.join('，')}{!!next?.reasons.length && '（此项仍待核）'}</p>}
      {!next && !!old?.reasons.length && <p className="warning">原问题需人工核对　{old.reasons.join('，')}</p>}
      <dl className="wf-diff-pair">{[old,next].map((item,i)=><div key={i}>
        <dt>{i ? '本次修订' : '原申请'}</dt>
        {item ? item.rows.map(row=><dd key={row.position}>{row.position}│ {row.line}</dd>) : <dd>无此项</dd>}
      </div>)}</dl>
    </li>)}</ul>
}

function ChangeRevision({original,lists}:{original:ChangeLists; lists:ChangeLists}) {
  let diff:ReturnType<typeof compareChange>
  try { diff = compareChange(original,lists) }
  catch (error) {
    return <p className="warning" role="status">无法对照。{reason(error)}</p>
  }
  const {before,after,items,sameBatch} = diff
  const pending = items.filter(x=>x.next?.reasons.length)
  const changed = items.filter(x=>!x.next?.reasons.length && x.kind !== '未改动')
  const unchanged = items.filter(x=>!x.next?.reasons.length && x.kind === '未改动')
  const count = (kind:string) => items.filter(x=>x.kind===kind).length
  return <section className="wf-diff wf-change" aria-label="双清单修订对照">
    <h3>重提前核对 · 仅本机对照</h3>
    {!sameBatch && <p className="warning">目标批次已变更（{before.target} → {after.target}），两批分开列出，原批次问题需另行核对。</p>}
    <p role="status">新增 {count('新增')} 项，移除 {count('移除')} 项，变更 {count('变更')} 项，未改动 {count('未改动')} 项。本次待核 {pending.length} 项，异常原行 {after.exceptions.length} 行。</p>
    {[before,after].map((source,i)=>source.exceptions.length > 0 && <div key={i}>
      <h3>{i ? '本次修订' : '原申请'} · 异常原行需逐行核对</h3>
      {source.exceptions.map(line=><p className="prose" key={line}>{line}</p>)}
    </div>)}
    {pending.length > 0 && <details open><summary>本次待核 {pending.length} 项</summary><ChangeRows items={pending}/></details>}
    {changed.length > 0 && <details open><summary>其余变动 {changed.length} 项（含移除）</summary><ChangeRows items={changed}/></details>}
    {unchanged.length > 0 && <details><summary>查看未改动且一致的 {unchanged.length} 项</summary>
      <ChangeRows items={unchanged}/></details>}
  </section>
}

type PreviewProps = {preview?: WorkflowPreview; reset: () => void; checking: boolean}
function Start({recovery, program, panel, act, busy, close, error, previous, preview, reset, checking, uncertain}: DialogProps & PreviewProps & {
  program: Program; previous?: WorkflowDetail; uncertain?: boolean
}) {
  const {key} = program
  const spec = program.active!
  const agreement = previous && key === 'agreement'
  const rejection = previous?.events.find(e=>e.action==='reject')?.note
  const [requestId] = useState(() => crypto.randomUUID())
  const [grantId, assign] = useState('')
  const [original] = useState(()=>key === 'change' && previous?.form?.rows ? decodeChange(previous.form.rows) : undefined)
  const [dual, toggle] = useState(!!original)
  const [lists, update] = useState<ChangeLists>(original ?? ['','',''])
  const [values, set] = useState<Record<string,string>>(original ? {...previous!.form,rows:''} : previous?.form ?? {})
  const input = dual ? {...values,rows:encodeChange(lists)} : values
  const excess = dual ? input.rows.length - 8192 : 0
  function editList(index:number, value:string) {
    if (recovery) return
    const next:ChangeLists = [...lists]
    next[index] = value
    reset(); confirm(false); update(next)
  }
  const [confirmed, confirm] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {confirm(false); heading.current?.focus()}, [preview])
  const target = panel.reviewers.find(r => r.grantId === grantId && r.userId !== panel.userId)
  useEffect(() => {
    if (previous && grantId && !target && !recovery) assign('')
  }, [previous, grantId, target, recovery])
  const line = (name: string, label: string, max=60, placeholder='', rows=0) => {
    const attrs = {value:values[name] ?? '', required:true, maxLength:max, placeholder,
      onChange:(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        if (recovery) return
        const value = e.target.value
        reset(); confirm(false)
        set(old => ({...old, [name]:value}))
      }}
    return <label className="field">{label}{rows ? <textarea {...attrs} rows={rows}/> :
      <input {...attrs} type={name === 'date' ? 'date' : 'text'}/>}</label>
  }
  const list = key === 'attendance' ? '代号 | 应计分钟 | 实际分钟' : key === 'travel' ? '单号 | 业务记录金额 | 账单金额' : '代号 | 原组织 | 新组织'
  const example = key === 'attendance' ? 'A01 | 480 | 460' : key === 'travel' ? 'B01 | 58.50 | 58' : 'A01 | 客服组 | 产品组'
  return <Modal title={(previous ? '修订重提 · ' : '') + spec.title + ' · v' + spec.version} busy={busy} close={close}>
    <p className="muted">{descriptions[key]}</p>
    {previous && <div className="wf-return">
      {rejection && <><strong>退回意见</strong><p className="prose">{rejection}</p></>}
      {agreement && previous.steps?.length > 0 && <details>
        <summary>原申请复核清单 · v{previous.version}</summary><p className="prose">{previous.steps.join('\n')}</p>
      </details>}
      <p>已填入原申请内容。请核对并修改，再选择复核人。原申请和意见会单独保留。</p>
      {previous.version !== spec.version && <p className="warning">流程已从 v{previous.version} 更新为 v{spec.version}，请核对新规则。</p>}
    </div>}
    <details open={!!previous}><summary>本次复核清单{agreement && ' · v' + spec.version}</summary>
      {spec.horizon && <p>提前 {spec.horizon} 天预检</p>}<p className="prose">{spec.steps}</p></details>
    <form onSubmit={e => {
      e.preventDefault()
      if (recovery || excess > 0 || !target || busy || checking || preview) return
      act({action:'preview', ...(previous ? {id:previous.id} : {key}), version:spec.version, input, grantId})
    }}>
      <fieldset className="wf-inputs" disabled={uncertain || !!recovery}>
      {line('subject',formLabels.subject,60,'使用脱敏代号')}
      {line('date',dateLabel(key))}
      {line('basis',formLabels.basis,240,'例如 2026 年第 4 期核对表')}
      {line('facts',formLabels.facts,1200,'请仅填写获准用于复核的内容',3)}
      {key === 'change' && <label className="wf-check"><input type="checkbox" checked={dual}
        onChange={e=>{if (recovery) return; reset();confirm(false);toggle(e.target.checked)}}/>核对线上与线下两份清单</label>}
      {dual ? <>
        <label className="field">目标批次<input type="text" required placeholder="例如 B12" value={lists[0]}
          onChange={e=>editList(0,e.target.value)}/></label>
        <p className="muted">按「批次、稳定项号、人员代号、原组织、新组织」五列直接粘贴表格，也可用 | 分隔。两份合计最多 100 行，每列最多 100 字。仅用合成资料，结果不代表批准。</p>
        {['线上清单','线下清单'].map((label,i)=><label key={label} className="field">{label}
          <textarea required rows={4} value={lists[i+1]} placeholder="B12 | T01 | A01 | 客服组 | 产品组"
            onChange={e=>editList(i+1,e.target.value)}/></label>)}
        {excess > 0 && <p role="alert" className="form-error">超出容量 {excess} 个字符（含分隔符和换行）。已保留输入，请检查粘贴范围或缩短代号。</p>}
      </> : key === 'renewal' ? line('exception',formLabels.exception,400,'列出待核事项，无异常请填写无',2)
        : key === 'agreement' ? <>{line('partyA',formLabels.partyA,80)}{line('partyB',formLabels.partyB,80)}{line('terms',formLabels.terms,1600,'请显式列出待核金额和日期',4)}</>
        : key === 'custom' ? line('proposal',formLabels.proposal,1600,'',4)
        : line('rows','每行一条，最多 100 行。' + list,8192,example,4)}
      <label className="field">指定复核人<select required value={target ? grantId : ''} onChange={e => {if (recovery) return; reset();assign(e.target.value);confirm(false)}}>
        <option value="">请选择另一位复核人</option>
        {panel.reviewers.filter(r => r.userId !== panel.userId).map(r =>
          <option value={r.grantId} key={r.grantId}>{r.name} · {r.userId}</option>)}
      </select></label>
      </fieldset>
      {previous && !panel.reviewers.some(r => r.userId !== panel.userId) &&
        <p className="warning">暂无可用复核人，请联系流程管理员。保留此窗口，名单会自动刷新。</p>}
      {original && dual && excess <= 0 && <ChangeRevision original={original} lists={lists}/>}
      {previous && key === 'change' && !!original !== dual &&
        <p className="warning">三列与双清单无法逐项对照，请人工核对原申请。</p>}
      {agreement && <AgreementRevision previous={previous} input={input}/>}
      {preview && <section className="wf-review wf-preview">
        <h3 tabIndex={-1} ref={heading}>本人预览 · v{preview.version}</h3>
        {previous && <p>原申请编号 {previous.id} · 本次修订将生成新申请</p>}
        <p>指定复核人　<strong>{preview.reviewer.name} · {preview.reviewer.userId}</strong></p>
        <div className="prose">{preview.draft}</div>
      </section>}
      <p className="warning">提交后，上述材料和草稿仅对你与指定复核人开放。不会写入业务系统。</p>
      {previous && preview && <label className="wf-check"><input type="checkbox" checked={confirmed} disabled={!grantId || !!recovery}
        onChange={e=>confirm(e.target.checked)}/>我已核对材料、修订草稿、当前流程 v{spec.version} 和复核人</label>}
      {error && <p role="alert" className="form-error">{error}</p>}
      {uncertain && <p className="warning">核对只查编号，不会提交。关闭将丢失本次申请标识与材料，不能再按原标识重试。</p>}
      <div className="modal-foot wf-submit-actions"><button type="button" className="secondary" onClick={close}>{uncertain || recovery ? '关闭' : '取消'}</button>
        {uncertain && <button type="button" className="primary" onClick={() => act({action:'receipt', requestId})}>核对提交结果</button>}
        {recovery ?? (preview ? <button type="button" className={uncertain ? 'secondary' : 'primary'} disabled={!target || busy || (!!previous && !confirmed)}
          onClick={() => act({...(previous ? {action:'revise',id:previous.id,confirm:confirmed} : {action:'submit',key}),
            version:spec.version, requestId, input, grantId, previewDigest:preview.digest})}>
          {previous ? '确认重提' : uncertain ? '按原申请重试' : '确认提交复核'}</button> :
          <button className="primary" disabled={excess > 0 || !target || checking}>
            {checking ? '正在预览…' : '预览草稿'}</button>)}</div>
    </form>
  </Modal>
}

function Redirect({item,panel,act,recovery}: Pick<DialogProps,'panel'|'act'|'recovery'> & {item:WorkflowDetail}) {
  const [requestId] = useState(() => crypto.randomUUID())
  const [grantId, assign] = useState('')
  const [confirmed, confirm] = useState(false)
  const choices = panel.reviewers.filter(r => r.userId !== item.creator && (!item.live || r.userId !== item.reviewer))
  const target = choices.find(r=>r.grantId===grantId)
  return <div className="wf-redirect">
    {!item.live && <p className="warning">原复核人已停用或失去复核资格。请改派或撤回。</p>}
    {!choices.length ? <p className="muted">暂无可改派的复核人，请联系流程管理员。</p> :
      <details><summary>改派复核人</summary>
        <label className="field">新复核人<select disabled={!!recovery} value={grantId} onChange={e=>{if (recovery) return; assign(e.target.value);confirm(false)}}>
          <option value="">请选择复核人</option>
          {choices.map(r=><option key={r.grantId} value={r.grantId}>{r.name} · {r.userId}</option>)}
        </select></label>
        <p>原申请将关闭。新复核人按原草稿和 v{item.version} 清单重新接手，无需重填材料。</p>
        {target && <label className="wf-check"><input type="checkbox" disabled={!!recovery} checked={confirmed}
          onChange={e=>confirm(e.target.checked)}/>确认将以上材料交由 {target.name}（{target.userId}）复核</label>}
        {!recovery && <button className="primary" disabled={!target || !confirmed} onClick={()=>act({
          action:'reassign', requestId, id:item.id, state:item.state, grantId, confirm:confirmed,
        })}>确认改派</button>}
      </details>}
  </div>
}

function RevisionDiff({item}: {item:WorkflowDetail}) {
  const comparison = item.comparison
  if (!comparison) return <p role="status" className="muted">暂时无法比较两份表单。</p>
  const {previous, changes} = comparison
  const value = (field:string,text:string|null) => {
    const lists = item.kind === 'change' && field === 'rows' && text ? decodeChange(text) : undefined
    if (lists) return ['目标批次','线上清单','线下清单'].map((label,i)=>
      <div key={label}><strong>{label}</strong><div className="prose">{lists[i]}</div></div>)
    return text ? text : <span className="muted">{text === null ? '未填写' : '空白'}</span>
  }
  return <details className="wf-diff">
    <summary>修订差异</summary>
    <dl className="wf-diff-pair">
      <div><dt>前一单 · SOP v{previous.version} · {state[previous.state]}</dt><dd>{previous.id}</dd></div>
      <div><dt>本单 · SOP v{item.version} · {state[item.state]}</dt><dd>{item.id}</dd></div>
    </dl>
    {changes.length === 0 ? <p>两版的表单字段一致。</p> : <ul className="wf-diff-changes">
      {changes.map(({field, before, after}) => <li key={field}>
        <h3>{field === 'date' ? dateLabel(item.kind) : formLabels[field]} · {before === null ? '新增' : after === null ? '删除' : '更正'}</h3>
        <dl className="wf-diff-pair">
          <div><dt>修改前</dt><dd>{value(field,before)}</dd></div>
          <div><dt>修改后</dt><dd>{value(field,after)}</dd></div>
        </dl>
      </li>)}
    </ul>}
  </details>
}

function Review({receiptNotice, recovery, preview, reset, checking, item, panel, act, busy, close, error, open}: DialogProps & PreviewProps & {receiptNotice?:string; item: WorkflowDetail; open:(id:string)=>void}) {
  const [opinion, edit] = useState('')
  const [checks, mark] = useState<number[]>([])
  const [editing, revise] = useState(false)
  const creator = panel.userId === item.creator
  const reviewer = !creator && item.live && item.reviewer === panel.userId
  const send = (action:string) => act({action, id:item.id})
  const program = panel.programs.find(p=>p.key===item.kind && p.active)
  const revisable = creator && item.state === 'rejected' && !item.next
  const canRevise = revisable && item.form && program && panel.reviewers.some(r=>r.userId!==panel.userId)
  if (editing && revisable && item.form && program) return <Start {...{program,panel,act,busy,close,error,recovery,preview,reset,checking}} previous={item}/>
  return <Modal title={item.title + ' · v' + item.version} busy={busy} close={close}>
    <div className="wf-review">
      {receiptNotice && <div role="status">{receiptNotice}</div>}
      <div className="wf-row"><span className="wf-badge">{state[item.state]}</span>
        <span>发起人 {item.creator} · 复核人 {item.reviewer}</span></div>
      {creator && item.previous?.reason === 'revise' && <RevisionDiff item={item}/>}
      <p className="prose">{item.draft}</p>
      <h2>办理记录</h2><Timeline events={item.events}/>
      {creator && !recovery && (item.previous || item.next) && <div className="wf-row">
        {item.previous && <button className="secondary" onClick={()=>open(item.previous!.id)}>
          {item.previous.reason==='revise' ? '查看退回的原申请' : '查看改派前的申请'}</button>}
        {item.next && <button className="secondary" onClick={()=>open(item.next!.id)}>
          {item.next.reason==='revise' ? '查看修订后的申请' : '查看改派后的申请'}</button>}
      </div>}
      {creator && ['pending','working'].includes(item.state) &&
        <Redirect key={item.state+':'+item.live} {...{panel,item,act,recovery}}/>}
      {revisable && !canRevise && <p className="warning">{!item.form
        ? '这份早期申请未保存原始表单。请核对原草稿后重新发起。'
        : !program ? '当前流程已暂停，重新发布后可修订重提。' : '暂无可用复核人，请联系流程管理员。'}</p>}
      {reviewer && item.state === 'working' && <>
        {item.kind === 'agreement' && <p className="warning">请核对双方代号、拟议条款和材料。金额或日期未确认，须退回补充。</p>}
        {item.steps.map((step, index) => <label className="wf-check" key={index}>
          <input type="checkbox" checked={checks.includes(index)} onChange={e => mark(e.target.checked
            ? [...checks,index].sort((a,b) => a-b) : checks.filter(n => n !== index))}/>{step}</label>)}
        <label className="field">复核意见<textarea value={opinion} rows={3} maxLength={400} onChange={e => edit(e.target.value)}/></label>
        <p className="muted">通过仅允许发起人下载草稿，不会签署协议、通知员工或变更记录。</p>
      </>}
      {error && <p role="alert" className="form-error">{error}</p>}
      <div className="modal-foot wf-submit-actions">
        {recovery}
        {canRevise && <button className="primary" onClick={()=>revise(true)}>修订后重提</button>}
        {creator && !recovery && ['pending','working'].includes(item.state) && <button className="secondary" onClick={() => send('withdraw')}>撤回申请</button>}
        {creator && item.state === 'approved' && <button className="primary" onClick={() => send('download')}><Glyph name="download"/>下载草稿</button>}
        {reviewer && item.state === 'pending' && <button className="primary" onClick={() => send('claim')}>接手复核</button>}
        {reviewer && item.state === 'working' && <>
          <button className="secondary" disabled={!opinion.trim()} onClick={() => act({action:'reject', id:item.id, opinion})}>退回申请</button>
          <button className="primary" disabled={!opinion.trim() || checks.length !== item.steps.length}
            onClick={() => act({action:'approve', id:item.id, checks, opinion})}>通过草稿</button>
        </>}
      </div>
    </div>
  </Modal>
}

type CaseSummary = WorkflowPanel['cases'][number]
function caseStatus(c: CaseSummary, panel: WorkflowPanel, ready: boolean) {
  const creator = c.creator === panel.userId
  if (c.followup) return {label: c.followup === 'reassign' ? '已改派' : '已修订重提'}
  if (c.state === 'pending' || c.state === 'working') {
    if (creator && c.needsReviewer) return {todo:true, label:ready ? '待改派' : '待改派 · 联系管理员或撤回'}
    if (!creator && c.reviewer === panel.userId) return {todo:true, label:c.state === 'pending' ? '待接手' : '待复核'}
  }
  if (creator && c.state === 'rejected') {
    if (!panel.programs.some(p => p.key === c.kind && p.active)) return {label:'已退回 · 流程已暂停，请联系管理员'}
    if (!ready) return {label:'已退回 · 暂无复核人，请联系管理员'}
    return {todo:true, label:'已退回 · 查看退回意见'}
  }
  return {label:state[c.state]}
}

// 详情可能晚于列表读到撤回、改派或重提。只同步同一编号的状态，不把原表单放进列表。
function reconcile(panel: WorkflowPanel, item: WorkflowDetail) {
  const current = panel.cases.find(c => c.id === item.id)
  if (!current) return panel
  const needsReviewer = item.creator === panel.userId && !item.live && ['pending','working'].includes(item.state)
  const followup = item.next?.reason
  if (current.state === item.state && !!current.needsReviewer === needsReviewer && current.followup === followup) return panel
  return {...panel, cases:panel.cases.map(c => c === current ? {...c,state:item.state,needsReviewer,followup} : c)}
}

export function WorkflowsPage({data}: {data: api.Workspace; refresh: () => void}) {
  return <WorkflowDesk key={data.session.csrf}/>
}

function WorkflowDesk() {
  const [panel, update] = useState<WorkflowPanel>()
  const [tab, show] = useState('发起申请')
  const [item, view] = useState<WorkflowDetail>()
  const [program, select] = useState<Program>()
  const [busy, wait] = useState(false)
  const [preview, setPreview] = useState<WorkflowPreview & {grantId:string}>()
  const [checking, check] = useState(false)
  const [uncertain, markUncertain] = useState(false)
  const [readingList, setReadingList] = useState(false)
  const [error, fail] = useState('')
  const [notice, inform] = useState('')
  const [settingsError, reportSettings] = useState('')
  const [receipt, remember] = useState<Receipt>()
  // 只在取得新申请编号时重置查找。刷新和打开详情会清掉回执提示，但应保留之后的输入。
  const [listGeneration, setListGeneration] = useState(0)
  const [decision, track] = useState<Decision>()
  const [pending, hold] = useState<PendingFollowup>()
  // 界面超时不会取消底层提交，原键查无时仍需区分尚未返回的请求。
  const revisions = useRef(new Map<Promise<unknown>,string>())
  const epoch = useRef(0)
  function display(latest: WorkflowDetail) {
    view(latest)
    update(current => current && reconcile(current, latest))
  }
  function reset() {
    epoch.current++
    setPreview(undefined); check(false); markUncertain(false); fail('')
  }
  const close = () => {reset(); hold(undefined); select(undefined); view(undefined); wait(false)}
  function syncRevision(next:WorkflowPanel, latest:WorkflowDetail, message?:string) {
    if (!item || latest.id !== item.id || latest.kind !== item.kind || next.userId !== panel?.userId ||
        latest.creator !== next.userId) {
      close(); update(undefined); fail('无法确认原申请，请重新读取。')
      return
    }
    const current = next.programs.find(p => p.key === latest.kind)?.active
    const valid = current && current.version === preview?.version && next.reviewers.some(r =>
      r.grantId === preview.grantId && r.userId === preview.reviewer.userId && r.name === preview.reviewer.name)
    if (!preview && !message && current && latest.form && !latest.next &&
        !next.reviewers.some(r => r.userId !== next.userId)) return
    if (!latest.form || latest.state !== 'rejected' || latest.next || !valid || message) {
      reset()
      update(reconcile(next,latest)); view(latest)
      fail(latest.next ? '原申请已另行提交，请打开后续申请核对。' :
        !current ? '流程已暂停，请联系流程管理员。' : (message || '流程或复核资格已变化。') + ' 请核对后重新预览。')
    }
  }
  async function refreshForm(ticket:number, message:string) {
    const timeout = setTimeout(() => {
      if (ticket === epoch.current) {reset(); wait(false); fail('刷新超时，请重新预览。')}
    }, 10000)
    try {
      const next = await api.request<WorkflowPanel>(base)
      if (ticket !== epoch.current) return
      if (item) {
        const latest = await api.request<WorkflowDetail>(base + '/' + encodeURIComponent(item.id))
        if (ticket === epoch.current) {syncRevision(next,latest,message); wait(false)}
        return
      }
      const current = next.programs.find(p => p.key === program?.key && p.active)
      update(next); select(current)
      fail(current ? message + ' 请核对当前版本和复核人后重新预览。' : '流程已暂停，请联系流程管理员。')
    } catch {
      if (ticket === epoch.current) {close(); update(undefined); fail('无法确认访问权限，请重新读取。')}
    } finally {clearTimeout(timeout)}
  }
  // 已拿到编号后只读列表与后续申请，读回超时不会把成功降为未知，也不再持有提交参数。
  async function readAfterSubmit({id,original}:Receipt) {
    const ticket = ++epoch.current
    setPreview(undefined); markUncertain(false); select(undefined); view(undefined)
    show('我的事项'); update(undefined); fail(''); wait(true)
    hold(undefined); remember({id,original}); inform('已提交复核，申请编号 ' + id)
    let stage = '事项列表'
    const timeout = setTimeout(() => {
      if (ticket !== epoch.current) return
      epoch.current++; wait(false); fail(stage + '读取超时，请刷新列表。')
    }, 10000)
    try {
      const next = await api.request<WorkflowPanel>(base)
      if (!Array.isArray(next?.cases) || !Array.isArray(next.programs) || !Array.isArray(next.reviewers))
        throw Error('列表不完整')
      if (ticket !== epoch.current) return
      if (original) {
        stage = '新申请详情'
        const latest = await api.request<WorkflowDetail>(base + '/' + encodeURIComponent(id))
        if (ticket !== epoch.current) return
        if (latest?.id !== id || latest.creator !== next.userId || latest.previous?.id !== original ||
            !Array.isArray(latest.events)) throw Error('新申请详情不匹配')
        view(latest)
        update(reconcile(next,latest))
      } else update(next)
    } catch (err) {
      if (ticket !== epoch.current) return
      if (original && accessLost(err)) {
        remember(undefined); inform(''); fail('无法确认访问权限，请重新读取。')
      } else fail(stage + '读取失败，请刷新列表。')
    } finally {
      clearTimeout(timeout)
      if (ticket === epoch.current) wait(false)
    }
  }
  async function download(body:Input, ticket:number) {
    const deadline = Date.now() + 15000
    const expire = () => {
      if (ticket !== epoch.current) return
      epoch.current++; wait(false)
      fail('下载超时，未发起下载。请核对草稿后重新点击下载。')
    }
    const timeout = setTimeout(expire, 15000)
    try {
      const result = await api.request<{text?:unknown}>(base, 'POST', body)
      if (ticket !== epoch.current) return
      if (Date.now() >= deadline) return expire()
      if (!item || item.state !== 'approved' || item.creator !== panel?.userId || item.id !== body.id ||
          !item.id.trim() || !item.reviewer.trim() || !item.draft.trim() ||
          typeof result.text !== 'string' || Object.keys(result).length !== 1 ||
          result.text !== downloadText(item.draft,item.id,item.reviewer)) {
        fail('下载内容不完整或与当前申请不符，未发起下载。请重新打开申请核对。')
        return
      }
      const link = document.createElement('a')
      const url = URL.createObjectURL(new Blob([result.text], {type:'text/plain;charset=utf-8'}))
      try {
        link.href = url
        link.download = '内部草稿-' + item.id + '.txt'
        link.click()
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 1000)
      }
      view(undefined)
      inform('已向浏览器发起下载，请在浏览器下载记录中查看。')
    } catch (err) {
      if (ticket !== epoch.current) return
      if (accessLost(err)) {
        close(); update(undefined); fail('无法确认访问权限，未发起下载。请重新读取事项。')
      } else fail('未发起下载。请检查连接并核对草稿后重试。')
    } finally {
      clearTimeout(timeout)
      if (ticket === epoch.current) wait(false)
    }
  }
  // 这四项只返回原单编号。状态可以被其他窗口改变，不能据此推断本次写入结果。
  async function readDecision({id,action,userId,confirmed}:Decision) {
    const ticket = ++epoch.current
    track({id,action,userId,confirmed}); fail(''); wait(true)
    try {
      const next = await bounded(api.request<WorkflowPanel>(base))
      if (ticket !== epoch.current) return
      if (!Array.isArray(next?.cases) || !Array.isArray(next.programs) || !Array.isArray(next.reviewers))
        throw Error('列表不完整')
      const row = next.cases.find(c=>c.id===id)
      if (next.userId !== userId || !row || (action === 'withdraw' ? row.creator : row.reviewer) !== userId)
        return unavailable()
      const latest = await bounded(api.request<WorkflowDetail>(base + '/' + encodeURIComponent(id)))
      if (ticket !== epoch.current) return
      if (latest?.id !== id || latest.creator !== row.creator || latest.reviewer !== row.reviewer ||
          !Object.hasOwn(state,latest.state) || !Array.isArray(latest.events) || !Array.isArray(latest.steps) ||
          typeof latest.draft !== 'string') throw Error('原单详情不匹配')
      if (action !== 'withdraw' && (!latest.live || latest.state === 'withdrawn')) return unavailable()
      if (!confirmed) {
        track({id,action,userId,confirmed,current:latest.state})
        return
      }
      if (latest.state === 'pending' || action !== 'claim' && latest.state === 'working')
        throw Error('尚未读到更新后的状态')
      track(undefined); update(reconcile(next,latest)); inform(verbs[action] + '已处理')
      if (action === 'claim') view(latest)
    } catch (err) {
      if (ticket !== epoch.current) return
      if (accessLost(err)) unavailable()
      else fail('暂时无法读取原单，请稍后刷新。')
    } finally {
      if (ticket === epoch.current) wait(false)
    }
    function unavailable() {
      track(undefined)
      fail((confirmed ? verbs[action] + '已处理。' : '') + '无法确认访问权限，请重新读取。')
    }
  }
  async function decide(body:Input, ticket:number) {
    const action = String(body.action)
    if (!panel || !item || item.id !== body.id) { wait(false); return }
    const id = item.id
    let confirmed = false
    try {
      const result = await bounded(api.request<{id?:string}>(base,'POST',body),15000)
      confirmed = result?.id === id && Object.keys(result).length === 1
    } catch (err) {
      if (ticket !== epoch.current) return
      const invalid = err instanceof api.ApiError && err.status === 400 && ['WORKFLOW_INPUT','INVALID_INPUT'].includes(err.code)
      const conflict = err instanceof api.ApiError && err.status === 409 && err.code === 'WORKFLOW_CHANGED'
      if (accessLost(err) || invalid || conflict) {
        if (!invalid) {
          view(undefined); update(undefined)
        }
        fail(reason(err)); wait(false)
        return
      }
    }
    if (ticket !== epoch.current) return
    view(undefined); update(undefined)
    const outcome = {id,action,userId:panel.userId,confirmed}
    if (confirmed) return readDecision(outcome)
    track(outcome); wait(false)
  }
  async function checkRevisionConflict(original:Input, conflict:string) {
    const ticket = ++epoch.current
    hold({body:original,missing:false,conflict})
    setPreview(undefined); wait(true); fail('')
    const id = String(original.id)
    const lookup = async () => {
      const receipt = await api.request<{id:string|null}>(base,'POST',{action:'receipt',requestId:original.requestId})
      if (receipt.id !== null && (typeof receipt.id !== 'string' || !receipt.id.trim() || receipt.id === id))
        throw Error('核对编号不完整')
      return receipt.id
    }
    const timeout = setTimeout(() => {
      if (ticket !== epoch.current) return
      epoch.current++; wait(false); fail('核对超时，旧稿已停止重试，请再次核对。')
    },15000)
    try {
      let found = await lookup()
      if (ticket !== epoch.current) return
      if (!found) {
        const next = await api.request<WorkflowPanel>(base)
        if (ticket !== epoch.current) return
        const latest = await api.request<WorkflowDetail>(base + '/' + encodeURIComponent(id))
        if (ticket !== epoch.current) return
        if (latest?.id !== id || latest.creator !== next.userId || (item &&
            (item.creator !== latest.creator || item.kind !== latest.kind || panel?.userId !== next.userId))) {
          close(); update(undefined); fail('无法确认原申请，请重新读取。')
          return
        }
        // 详情读取期间可能已有提交落库。不能用关联编号代替原键回执。
        const inFlight = [...revisions.current.values()].includes(String(original.requestId))
        found = await lookup()
        if (ticket !== epoch.current) return
        if (!found) {
          if (inFlight) {
            fail('原提交仍在等待响应，请稍后再核对。')
            return
          }
          const row = next.cases.find(c=>c.id===id && c.creator===next.userId)
          if (!row || row.kind !== latest.kind || row.followup && !latest.next ||
              !latest.next && (row.state !== 'rejected' || latest.state !== 'rejected' || !latest.form)) {
            fail('原申请状态尚未核实，请稍后再核对。')
            return
          }
          hold(undefined); wait(false)
          if (!item || latest.next) {
            reset(); update(reconcile(next,latest)); view(latest)
            fail(latest.next ? '原申请已有后续，请查看关联申请核对。' : '未查到本次提交，请重新打开修订。')
          } else syncRevision(next,latest,conflict)
          return
        }
      }
      setListGeneration(value => value + 1)
      return readAfterSubmit({id:found,original:id})
    } catch (err) {
      if (ticket !== epoch.current) return
      if (accessLost(err)) {close(); update(undefined); fail(reason(err))}
      else fail('暂时无法核实本次提交，旧稿已停止重试，请再次核对。')
    } finally {
      clearTimeout(timeout)
      if (ticket === epoch.current) wait(false)
    }
  }
  async function run(body?: Input, detail?: string) {
    if (pending) {
      const checkingOriginal = body?.action === 'receipt' && body.requestId === pending.body.requestId
      if (checkingOriginal && pending.conflict) return checkRevisionConflict(pending.body,pending.conflict)
      if (!checkingOriginal && !(pending.missing && body === pending.body)) return
    }
    const ticket = ++epoch.current
    const reading = body?.action === 'preview'
    const sending = body?.action === 'submit'
    const lookup = body?.action === 'receipt'
    const followup = body?.action === 'revise' || body?.action === 'reassign'
    const original = followup ? body : lookup ? pending?.body : undefined
    remember(undefined)
    fail(''); check(reading); wait(!reading); inform('')
    if (body && ['claim','approve','reject','withdraw'].includes(String(body.action))) return decide(body,ticket)
    if (body?.action === 'download') return download(body,ticket)
    const timeout = (reading || sending || lookup || followup) && setTimeout(() => {
      if (ticket !== epoch.current) return
      epoch.current++; wait(false); check(false)
      if (original) hold({body:original,missing:false})
      else markUncertain(sending || lookup)
      fail(reading ? '预览超时，请重新预览。' : lookup ? '核对超时，提交结果仍未知，请再次核对。' : '提交结果未知，请先核对提交结果。')
    }, 15000)
    setReadingList(!detail && !body)
    let submitted = false
    if (detail) view(undefined)
    try {
      if (body) {
        if (reading) {
          const result = await api.request<WorkflowPreview>(base, 'POST', body)
          if (ticket !== epoch.current) return
          const target = panel?.reviewers.find(r => r.grantId === body.grantId)
          if (!target || result?.id !== body.id || result?.version !== body.version || result.reviewer?.userId !== target.userId ||
              result.reviewer.name !== target.name || typeof result.draft !== 'string' || !result.draft.trim() ||
              typeof result.digest !== 'string' || !/^[a-f0-9]{64}$/.test(result.digest))
            throw Error('预览信息不完整或复核人已变化，请刷新后重新预览。')
          setPreview({...result, grantId:String(body.grantId)})
          return
        }
        const request = api.request<{id?:string}>(base, 'POST', body)
        if (body.action === 'revise') revisions.current.set(request,String(body.requestId))
        const result = await (body.action === 'revise' ? request.finally(()=>revisions.current.delete(request)) : request)
        if (ticket !== epoch.current) return
        if (sending || lookup || followup) {
          if (lookup && result.id === null) {
            if (original) hold({body:original,missing:true})
            fail('暂未查到申请，原请求可能仍在处理，请稍后再核对。')
            return
          }
          if (typeof result.id !== 'string' || !result.id.trim() || result.id === original?.id) throw Error('未收到申请编号。')
          if (timeout) clearTimeout(timeout)
          setListGeneration(value => value + 1)
          return readAfterSubmit({id:result.id,original:original && String(original.id)})
        }
        submitted = true
        if (result.id && tab !== '待我处理') show('我的事项')
        select(undefined); view(undefined)
        inform((verbs[String(body.action)] || '操作') + '已处理')
      }
      const retry = '点击“重试”只会重新读取列表。'
      const list = api.request<WorkflowPanel>(base)
      const next = await (body ? list : bounded(list,10000,'列表读取超时。' + retry))
      if (ticket !== epoch.current) return
      update(next)
      if (!body && !detail && panel) inform('已刷新')
      if (tab === '流程设置' && !next.admin) show('发起申请')
      if (detail) {
        const item = await bounded(api.request<WorkflowDetail>(base + '/' + encodeURIComponent(detail)),
          10000,'详情读取超时。' + retry + '请重新选择申请。')
        if (ticket !== epoch.current) return
        if (item?.id !== detail) throw Error('申请编号不符，已隐藏详情。' + retry + '请重新选择申请。')
        display(item)
      }
    } catch (err) {
      if (ticket !== epoch.current) return
      const revision = body?.action === 'revise' || (reading && !!body.id)
      if (pending && body?.action === 'revise' && err instanceof api.ApiError &&
          err.status === 409 && err.code === 'WORKFLOW_CHANGED') {
        if (timeout) clearTimeout(timeout)
        return checkRevisionConflict(body,reason(err) || '原稿已失效。')
      }
      if (revision && !pending && err instanceof api.ApiError && err.status === 409) {
        if (timeout) clearTimeout(timeout)
        setPreview(undefined); check(false); wait(true)
        await refreshForm(ticket, reason(err))
        return
      }
      if (revision && accessLost(err)) {
        close(); update(undefined); fail(reason(err))
        return
      }
      if (revision && !pending && err instanceof api.ApiError && err.status === 400) setPreview(undefined)
      if (original) {
        if (accessLost(err)) {
          close(); update(undefined); fail(reason(err))
          return
        }
        if (lookup || pending || !(err instanceof api.ApiError) || (err.status ?? 500) >= 500 || err.status === 408) {
          hold({body:original,missing:false})
          fail(lookup ? '暂时无法核对，提交结果仍未知，请稍后再次核对。' : '提交结果未知，请先核对提交结果。')
          return
        }
      }
      if (lookup) {
        fail('暂时无法核对，提交结果仍未知，请稍后再次核对。')
        return
      }
      if (!submitted && (reading || sending)) {
        if (!(err instanceof api.ApiError) || (err.status ?? 500) >= 500) {
          markUncertain(sending)
          fail(reason(err) + (sending ? ' 提交结果未知，请先核对提交结果。' : ' 未提交申请。'))
          return
        }
        setPreview(undefined); markUncertain(false)
        if (err.status === 403 || err.status === 409) {
          if (timeout) clearTimeout(timeout)
          wait(true)
          await refreshForm(ticket, reason(err))
          return
        }
      }
      if (!body || submitted || err instanceof api.ApiError && !['WORKFLOW_INPUT','INVALID_INPUT'].includes(err.code)) {
        select(undefined); view(undefined); update(undefined)
      }
      fail(submitted ? '操作已处理，请重新读取最新事项。' : reason(err))
    } finally {
      if (timeout) clearTimeout(timeout)
      if (ticket === epoch.current) {wait(false); check(false); setReadingList(false)}
    }
  }
  useEffect(() => {
    void run()
    return () => {epoch.current++}
  }, [])
  useEffect(() => {
    if (!preview || !program || busy || uncertain) return
    const ticket = epoch.current
    let pending = false
    const unavailable = () => {
      reset()
      fail('无法确认流程或复核资格，请重新预览。')
    }
    const timer = setInterval(async () => {
      if (ticket !== epoch.current) return
      if (pending) return unavailable()
      pending = true
      try {
        const next = await api.request<WorkflowPanel>(base)
        if (ticket !== epoch.current) return
        const current = next.programs.find(p => p.key === program.key && p.active)
        if (current?.active?.version !== preview.version || !next.reviewers.some(r =>
          r.grantId === preview.grantId && r.userId === preview.reviewer.userId && r.name === preview.reviewer.name)) {
          reset(); update(next); select(current)
          fail(current ? '流程或复核资格已变化，请核对后重新预览。' : '流程已暂停，请联系流程管理员。')
        }
      } catch {
        if (ticket === epoch.current) unavailable()
      } finally {
        pending = false
      }
    }, 5000)
    return () => clearInterval(timer)
  }, [preview, program, busy, uncertain])
  const itemId = item?.id
  const awaitingReviewer = item?.creator === panel?.userId && item?.state === 'rejected' &&
    !!item.form && !panel?.reviewers.some(r => r.userId !== panel.userId)
  useEffect(() => {
    if (!itemId || busy) return
    let reading = false
    let disposed = false
    const unavailable = (denied=false) => {
      if (pending && !denied) {
        // 断线时隐藏无法复核权限的材料，仍允许凭本次标识核对。
        epoch.current++; view(undefined); update(undefined); fail('无法读取原申请，请先核对提交结果。')
        return
      }
      close(); update(undefined); fail('无法确认访问权限，请重新读取。')
    }
    const check = setInterval(async () => {
      const ticket = epoch.current
      if (reading) {
        // 上次核验仍无响应，移除无法确认权限的详情并使迟到的响应失效。
        unavailable()
        return
      }
      reading = true
      try {
        const latest = await api.request<WorkflowDetail>(base + '/' + itemId)
        if (disposed || ticket !== epoch.current) return
        if (latest?.id !== itemId || latest.creator !== item?.creator) return unavailable(true)
        if (!pending && (preview || checking) && (latest.next || !latest.form || latest.state !== 'rejected')) {
          reset(); display(latest)
          return
        }
        if ((preview || awaitingReviewer) && !pending) {
          const next = await api.request<WorkflowPanel>(base)
          if (!disposed && ticket === epoch.current) syncRevision(next,latest)
        } else if (!pending) display(latest)
      } catch (err) {
        if (!disposed && ticket === epoch.current) unavailable(accessLost(err))
      } finally {
        reading = false
      }
    }, 5000)
    return () => {disposed = true; clearInterval(check)}
  }, [itemId,busy,pending,preview,checking,awaitingReviewer])
  async function reloadSettings() {
    const ticket = ++epoch.current
    wait(true)
    try {
      const next = await bounded(api.request<WorkflowPanel>(base))
      if (ticket !== epoch.current) return
      update(next); show(next.admin ? '流程设置' : '发起申请')
      inform(next.admin ? '已重新读取，请核对当前版本和变更记录。' : '已失去流程管理权限。')
      reportSettings('')
    } catch {
      if (ticket === epoch.current) fail('读取失败，请稍后再核对。')
    } finally {
      if (ticket === epoch.current) wait(false)
    }
  }
  if (settingsError) return <div className="wf-card">
    <p role="alert">{settingsError} {error}</p>
    <button className="secondary" disabled={busy} onClick={reloadSettings}>{busy ? '正在读取…' : '只读核对流程设置'}</button>
  </div>
  const recovery = pending && <>
    <p className="warning">{pending.conflict ? '旧稿已停止重试。核对只读取提交结果和原申请。' : '核对只查编号，不会提交。'}关闭将丢失本次申请标识与材料。</p>
    <button type="button" className="primary" disabled={busy}
      onClick={()=>run({action:'receipt',requestId:pending.body.requestId})}>核对提交结果</button>
    {pending.missing && <button type="button" className="secondary" disabled={busy}
      onClick={()=>run(pending.body)}>按原申请重试</button>}
  </>
  if (decision) return <div className="wf-card">
    <div role="status">{verbs[decision.action]}{decision.confirmed ? '已处理' : '结果待核'} · 申请编号 {decision.id}</div>
    {!decision.confirmed && <p>原请求可能仍在处理。刷新只查看当前状态，无法确认本次操作，请勿重复提交。</p>}
    {decision.current && <p role="status">当前状态 · {state[decision.current]}</p>}
    {error && <p role="alert">{error}</p>}
    <div className="wf-row">
      <button className="primary" disabled={busy} onClick={()=>readDecision(decision)}>{busy ? '正在读取…' : '刷新原单状态'}</button>
      <button className="secondary" disabled={busy} onClick={()=>{track(undefined); void run()}}>返回事项列表</button>
    </div>
  </div>
  if (!panel && pending) return <div className="wf-card">
    <p>{verbs[String(pending.body.action)]} · 原申请编号 {String(pending.body.id)}</p>
    <p role="alert">{error}</p>{recovery}
    <button className="secondary" disabled={busy} onClick={()=>{close();void run()}}>关闭</button>
  </div>
  if (!panel && receipt) return <div className="wf-card">
    <div role="status">{notice}</div>
    {error ? <><p role="alert">{error}</p>
      <button className="secondary" onClick={() => void readAfterSubmit(receipt)}>刷新事项列表</button></> :
      <Status>正在读取事项…</Status>}
  </div>
  if (!panel) return error ? <Problem error={new Error(error)} retry={() => run()}/> : <Status>正在读取流程…</Status>
  const tabs = ['发起申请', '我的事项', '待我处理', ...(panel.admin ? ['流程设置'] : [])]
  const ready = panel.reviewers.some(r => r.userId !== panel.userId)
  const cases = panel.cases.map(c => ({...caseStatus(c, panel, ready), c}))
  const todo = cases.filter(row => row.todo)
  const inbox = tab === '待我处理'
  const visible = inbox ? todo : cases
  const active = panel.programs.filter(p => p.active)
  function switchTab(name: string) {
    show(name); fail(''); inform('')
    if (name === '我的事项' || name === '待我处理') void run()
  }
  function resetRevision() {
    // 普通键入不打断正在进行的原单验权，仅使未完成的预览及已展示的结果失效。
    if (checking || preview) reset()
    else fail('')
  }
  const props = {busy, panel, close, error, act: (b: Input) => void run(b)}
  return <>
    <div className="section-head"><h1>流程与办理</h1>
      <button className="secondary" disabled={busy} onClick={() => run()}><Glyph name="refresh"/>{readingList ? '刷新中…' : '刷新'}</button></div>
    <fieldset disabled={busy} className="wf-wrap">
      <div className="wf-row">{tabs.map(name => <button key={name} className={name === tab ? 'primary' : 'secondary'}
        aria-label={name === '待我处理' ? (readingList ? '正在读取待办' : '待我处理 ' + todo.length + ' 项') : undefined}
        aria-pressed={name === tab} onClick={() => switchTab(name)}>{name}
        {name === '待我处理' && <span className="wf-count">{readingList ? '…' : todo.length}</span>}</button>)}</div>
      {notice && !(receipt?.original && item) && <div role="status">{notice}</div>}
      {tab === '我的事项' && panel.canReconcile === true && !busy && !error && !item && <ActionLookup/>}
      {error && !program && !item && <Problem error={new Error(error)} retry={() => run()}/>}
      {tab === '流程设置' && panel.admin ? <Configure panel={panel} act={props.act} finish={(next,message) => {
        update(next); inform(next ? message : ''); fail(''); reportSettings(next ? '' : message)
      }}/> :
        tab === '我的事项' || inbox ? <CaseList key={tab + ':' + listGeneration} panel={panel} inbox={inbox} reading={readingList}
          rows={visible} open={id => run(undefined,id)}/> : <>
          {(!ready || !active.length) && <p className="wf-card">{!active.length ? '暂无已发布流程。' : '暂无其他可用复核人。'}
            {panel.admin ? '请先在流程设置中授予复核资格并发布流程。' : '请联系流程管理员。'}</p>}
          <div className="wf-grid">{active.map(p =>
            <article className="wf-card" key={p.key}><h2>{p.active!.title}</h2><p className="muted">{descriptions[p.key]}</p>
              <div className="wf-row"><span className="wf-badge">v{p.active!.version} · {p.active!.steps.split('\n').length} 项复核</span>
                <button disabled={!ready} className="secondary" onClick={() => {select(p); fail('')}}>发起</button></div></article>)}</div>
        </>}
    </fieldset>
    {program && <Start {...props} program={program} preview={preview} reset={reset} checking={checking} uncertain={uncertain}/>}
    {item && <Review preview={preview} reset={resetRevision} checking={checking} receiptNotice={receipt?.original ? notice : undefined} recovery={recovery} key={item.id} {...props} item={item} open={id=>run(undefined,id)}/>}
  </>
}

function CaseList({panel,inbox,reading,rows,open}:{
  panel:WorkflowPanel; inbox:boolean; reading:boolean
  rows:(ReturnType<typeof caseStatus> & {c:CaseSummary})[]; open:(id:string)=>void
}) {
  const [number,setNumber] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const query = number.trim().toLowerCase()
  const matches = query ? rows.filter(({c}) => c.id.toLowerCase().includes(query)) : rows
  function clear() {
    setNumber('')
    input.current?.focus()
  }
  if (reading) return <Status>正在读取事项…</Status>
  return <>
    <div className="wf-row">
      <label className="search wf-lookup"><span>申请编号</span><input ref={input} type="search" autoComplete="off" spellCheck={false}
        placeholder="输入完整或部分编号" value={number} onChange={e=>setNumber(e.target.value)}
        onKeyDown={e=>{
          if (e.key === 'Escape' && !e.nativeEvent.isComposing) {e.preventDefault(); clear()}
        }}/></label>
      {number && <button type="button" className="secondary" onClick={clear}>清除编号</button>}
      <span role="status" className="muted">{query && (matches.length
        ? `匹配 ${matches.length} 项，共 ${rows.length} 项`
        : `当前${inbox ? '待办' : '事项列表'}中没有匹配的申请编号。请核对编号或刷新列表。`)}</span>
    </div>
    {!query && !rows.length && <p className="empty">{inbox
      ? '暂无需要你处理的事项。' : '暂无本人申请或指派给我的复核事项。'}</p>}
    {matches.map(({c,label,todo}) => <button className="wf-card wf-case" key={c.id} onClick={() => open(c.id)}>
      <span><strong>{c.subject}</strong><span className="muted">{c.title} · v{c.version} · {time(c.created)}</span>
        <span className="muted">申请编号 {c.id}</span></span>
      <span className={todo ? 'wf-badge' : ''}>{c.creator === panel.userId ? '我发起的' : '指派给我'} · {label}</span>
    </button>)}
  </>
}
