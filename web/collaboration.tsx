import {useLayoutEffect, useRef, useState, type RefObject} from 'react'
import type {Plaza, Result, SavedTeam, TeamSummary, Preview, OperationReceipt} from '../collaboration/index.ts'
import {ApiError, needsLogin, request, type Workspace} from './api.ts'
import {Avatar, Glyph, reason, Status} from './ui.tsx'

type Props = {data: Workspace; refresh: () => void; start?: (id: string) => void}
type Member = {employeeId: string; focus: string}
type Team = {runId: string; ids: string[]}
type Draft = {members: Member[]; text: string; team?: Team; confirmed: boolean; correction?: string}
const empty: Draft = {members:[],text:'',confirmed:false}
type Target = {kind: 'requests' | 'runs'; id: string}
type Review = {target: Target} & (
  {phase: 'submitting' | 'loading' | 'checking' | 'paused'} |
  {phase: 'ready'; result: Result} |
  {phase: 'error'; error: string}
)
const base = '/collaboration'
const status = {
  hidden: '有不可见的分项，请核对原咨询授权及资料状态。',
  waiting: '有分项正在处理，请稍后刷新。',
  failed: '有分项未完成，请核对授权及员工配置。',
  review: '有分项待核对，请先查看本人私聊。结果未明时请勿重发，可请管理员核对原请求。',
}
const progress = {
  waiting: '正在处理',
  failed: '未完成',
  review: '待核对',
}
const guidance = {
  waiting: '请稍后刷新本次结果。',
  failed: '请核对授权及员工配置。',
  review: '请先查看本人私聊。结果未明时请勿重发，可请管理员核对原请求。',
}
const time = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'medium', hourCycle: 'h23',
})

// 只取已完成记录的成员和顺序。匿名状态无法证明原授权，不能拼凑部分成员。
function completedTeam(result: Result): Team | undefined {
  if (result.answers.length < 2 || result.answers.length > 4) return
  const ids: string[] = []
  for (const answer of result.answers) {
    if (answer.status !== 'ready' || answer.lead !== (ids.length === 0) ||
      !answer.employeeId || ids.includes(answer.employeeId)) return
    ids.push(answer.employeeId)
  }
  return {runId:result.id, ids}
}

export function CollaborationPage(props: Props) {
  const {session,employees} = props.data
  const key = JSON.stringify([session.organization,session.userId,session.csrf,session.revision,
    employees.map(e => [e.id,e.name,e.access])])
  return <Collaboration key={key} {...props}/>
}

function correctionError(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status === 400 && error.code === 'COLLABORATION_CORRECTION'
}

function CommonQuestion({text,placeholder,error,change,controlledFocus}: {
  controlledFocus?:RefObject<HTMLTextAreaElement|null>; text:string; placeholder:string; error?:string; change:(value:string)=>void
}) {
  const input=useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(()=>{if(error && !controlledFocus)input.current?.focus()},[error,controlledFocus])
  return <>
    <label className="field">共同问题<textarea ref={controlledFocus??input} maxLength={3200} rows={4} value={text}
      aria-invalid={!!error} placeholder={placeholder} onChange={e=>change(e.target.value)}/></label>
    {error && <p className="problem" role="alert">{error}</p>}
  </>
}

function Collaboration({data, refresh, start}: Props) {
  // 只在同一授权工作区内跨页签保留待核操作。身份或权限变化会重建 Collaboration。
  const [operation,setOperation]=useState<TeamOperation>()
  const [consultation,track]=useState<Consultation>()
  const seenTeams=useRef(new Set<string>())
  const [saved, showSaved] = useState(false)
  const [seed, setSeed] = useState<Member[]>([])
  const [reload, bump] = useState(0)
  const [page, open] = useState<'plaza'|'run'|'publish'>('plaza')
  const [state, setState] = useState<Plaza>()
  const [query, search] = useState('')
  const [error, fail] = useState('')
  const [notice, notify] = useState('')
  const [busy, setBusy] = useState(false)
  const [note, describe] = useState('')
  const [publishId, pick] = useState('')
  const [draft, setDraft] = useState<Draft>(empty)
  const {members,text,team,confirmed} = draft
  const form = useRef<HTMLHeadingElement>(null)
  const [review, setReview] = useState<Review>()
  const [submitting, setSubmitting] = useState(false)
  const submission = useRef<Target | null>(null)
  const readVersion = useRef(0)
  const lock = useRef(false)
  const generation = useRef(0)
  const owned = data.employees.filter(e => !e.access && !state?.listings.some(p => p.employeeId === e.id))
  const publish = owned.find(e => e.id === publishId) ?? owned[0]
  const member = (id: string) => members.find(m => m.employeeId === id)
  const name = (id: string) => data.employees.find(e => e.id === id)?.name ?? '已不可用的员工'
  const memberLabel = (id: string) => {
    const employee = data.employees.find(e => e.id === id)
    if (!employee) return
    return data.employees.some(e => e.id !== id && e.name === employee.name)
      ? employee.name + '（' + id + '）' : employee.name
  }
  const prior = review?.phase === 'ready' && completedTeam(review.result)
  const listed = prior && state?.runs.some(run => run.id === prior.runId) &&
    prior.ids.every(id => data.employees.some(e => e.id === id))
  const checking = review?.phase === 'checking'
  const started = !!(members.length || text || team)
  const ready = !busy && !submitting && !checking && members.length >= 2 && !!text.trim() && (!team || confirmed)
  const available = state?.listings.filter(p =>
    (p.name + ' ' + p.note + ' ' + p.owner).toLowerCase().includes(query.trim().toLowerCase()))

  function discardReuse() {
    setDraft(current => current.team ? empty : current)
  }

  function choose(members: Member[]) {
    setDraft({...draft,members,confirmed:false})
  }

  async function call(path = '', body?: object, message?: string) {
    if (lock.current) return
    const scope = ++generation.current
    lock.current = true
    setBusy(true)
    fail('')
    notify('')
    try {
      if (path) {
        await request(base + path, 'POST', body)
        if (scope !== generation.current) return
        if (message) notify(message)
        if (path === '/publish') { describe(''); pick('') }
      }
      const home = await request<Plaza>(base)
      if (scope === generation.current) setState(home)
    } catch (error) {
      if (scope === generation.current) {
        fail(reason(error))
        setState(undefined)
      }
    } finally {
      if (scope === generation.current) { lock.current = false; setBusy(false) }
    }
  }

  async function read(target: Target) {
    const version = ++readVersion.current
    discardReuse()
    setReview({target,phase:'loading'})
    try {
      const result = await request<Result>(base + '/' + target.kind + '/' + target.id)
      if (version !== readVersion.current) return
      if (target.kind === 'runs' && result.id !== target.id) throw new Error('协作记录不一致。')
      setReview({target:{kind:'runs',id:result.id},phase:'ready',result})
    } catch (error) {
      if (version === readVersion.current) setReview({target,phase:'error',error:reason(error)})
    }
  }

  useLayoutEffect(() => {
    void call()
    const suspend = () => {
      readVersion.current++
      discardReuse()
      setReview(current => current && {target:current.target,phase:'paused'})
    }
    const onVisibility = () => {
      if (document.hidden) {
        suspend()
        generation.current++
        lock.current = false
        setBusy(false)
        setState(undefined)
      } else void call()
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('offline', suspend)
    window.addEventListener('pagehide', suspend)
    return () => {
      generation.current++
      readVersion.current++
      submission.current = null
      lock.current = false
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('offline', suspend)
      window.removeEventListener('pagehide', suspend)
    }
  }, [])
  function toggle(id: string) {
    if (member(id)) choose(members.filter(m => m.employeeId !== id))
    else if (members.length < 4) choose([...members, {employeeId: id, focus: ''}])
  }

  // 进入复用和最终发起都重读当前账号的成员、最近记录及可见分项。核验期间不展示旧内容。
  async function checkTeam(source: Team, sending: boolean) {
    if (submission.current || busy || checking || (sending ? !ready : started)) return
    const version = ++readVersion.current
    const target = {kind:'runs',id:source.runId} as const
    setReview({target,phase:'checking'})
    setDraft(empty)
    try {
      const token = data.session.csrf
      const [employees,home,result] = await Promise.all([
        request<Workspace['employees']>('/employees','GET',undefined,token),
        request<Plaza>(base,'GET',undefined,token),
        request<Result>(base + '/runs/' + source.runId,'GET',undefined,token),
      ])
      if (version !== readVersion.current) return
      const current = completedTeam(result)
      const eligible = (id: string) => employees.some(e => e.id === id && data.employees.some(prior =>
        prior.id === id && prior.name === e.name && prior.access === e.access))
      if (!current || current.runId !== source.runId || !home.runs.some(run => run.id === source.runId) ||
          current.ids.length !== source.ids.length || !current.ids.every((id,i) => id === source.ids[i] && eligible(id)) ||
          !members.every(m => eligible(m.employeeId))) throw new Error('协作记录或可用成员已变化。')
      setState(home)
      if (sending) {
        void submit()
      } else {
        setReview(undefined)
        setDraft({...empty,team:current,members:current.ids.map(employeeId => ({employeeId,focus:''}))})
        window.requestAnimationFrame(() => { if (version === readVersion.current) form.current?.focus() })
      }
    } catch {
      if (version === readVersion.current) setReview({target,phase:'error',
        error:'无法核对完整记录和成员权限，已清空复用草稿，未发起协作。'})
    }
  }
  async function submit() {
    if (submission.current || !ready) return
    // 正式内网可使用 HTTP，此入口也需要生成不可预测的原请求键。
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    const id = Array.from(bytes, byte => byte.toString(16).padStart(2,'0')).join('')
    const target = {kind:'requests',id} as const
    const version = ++readVersion.current
    submission.current = target
    setSubmitting(true)
    setReview({target,phase:'submitting'})
    const input = {requestId:target.id,text:text.trim(),members:members.map(m => ({...m, focus:m.focus.trim()}))}
    setDraft(empty)
    let rejected = false
    try {
      const response = await request<Result>(base + '/run', 'POST', input, data.session.csrf)
      if (version === readVersion.current) void read({kind:'runs',id:response.id})
    } catch (error) {
      if (version !== readVersion.current) return
      if (correctionError(error)) {
        rejected = true
        setReview(undefined)
        setDraft({...draft,confirmed:false,correction:error.message})
      } else setReview({target,phase:'error',error:reason(error)})
    } finally {
      if (submission.current === target) {
        submission.current = null
        setSubmitting(false)
        if (!rejected && !document.hidden) void call()
      }
    }
  }

  return <div className="colab">
    <div className="section-head">
      <h1>广场与协作</h1>
      <button className="secondary" disabled={busy} onClick={() => {
        discardReuse()
        if (saved) {setSeed([]); bump(n=>n+1)}
        if (page === 'run' && review) void read(review.target)
        void call()
      }}><Glyph name="refresh" size={15}/>刷新</button>
    </div>
    <div className="colab-tabs">
      {([['plaza','员工广场'], ['run','组队协作'], ['publish','发布与审批']] as const).map(([id, label]) =>
        <button key={id} disabled={busy} aria-pressed={page === id} onClick={() => {
          if (page === id) return
          readVersion.current++
          discardReuse()
          setReview(undefined)
          setSeed([])
          showSaved(false)
          open(id)
          notify('')
        }}>
          {label}{id === 'publish' && !!state?.requests.length && <strong>{state.requests.length}</strong>}
        </button>)}
    </div>
    {error && <p className="problem" role="alert">{error}<button className="secondary" onClick={() => void call()}>重新核对</button></p>}
    {notice && <p role="status" className="colab-notice">{notice}</p>}
    {busy && <Status>正在更新广场…</Status>}
    {state && page === 'plaza' && <>
      <label className="search"><Glyph name="search" size={16}/><input aria-label="搜索广场" type="search"
        value={query} onChange={e => search(e.target.value)} placeholder="搜索员工、简介或负责人账号"/></label>
      {!available?.length && <div className="empty">{query.trim() ? '没有找到匹配的员工。' : '组织内还没有发布的数字员工。'}
        {!query.trim() && <button className="secondary" onClick={() => open('publish')}>发布我的员工</button>}
      </div>}
      <div className="profiles">{available?.map(p => <article key={p.id} className="profile">
        <div className="profile-head"><Avatar/><h2>{p.name}</h2></div>
        <p className="caption">负责人 · {p.owner}</p><p className="colab-copy">{p.note}</p>
        <div className="profile-foot">
          {p.available ? <>
            {member(p.employeeId) ? <button className="text-btn" onClick={() => open('run')}>查看协作组</button> :
              <button className="text-btn" disabled={busy || members.length >= 4} onClick={() => toggle(p.employeeId)}>
                <Glyph name="add" size={16}/>加入协作</button>}
            {start && data.employees.some(e => e.id === p.employeeId)
              ? <button className="secondary" onClick={() => start(p.employeeId)}>发起对话</button>
              : <button className="secondary" onClick={refresh}>同步授权</button>}
          </> : p.requested ? <>
            <span className="muted">已申请</span>
            <button className="text-btn" disabled={busy} onClick={() => void call('/cancel',{requestId: p.requested},'已撤回申请。')}>撤回申请</button>
          </> : <button className="secondary" disabled={busy} onClick={() => void call('/apply',{listingId:p.id},'申请已提交，请等待负责人授权。')}>申请咨询</button>}
        </div>
      </article>)}</div>
    </>}
    {state && page === 'publish' && <>
      {!!state.requests.length && <section className="profile">
        <h2>待处理的咨询申请</h2>
        {state.requests.map(r => <div className="colab-row" key={r.id}>
          <span>{r.applicant} 申请咨询 {r.name}</span>
          {r.state === 'pending' ? <>
            <button className="secondary" disabled={busy} onClick={() => void call('/reject',{requestId:r.id},'申请已拒绝。')}>拒绝</button>
            <button className="primary" disabled={busy} onClick={() => void call('/approve',{requestId:r.id},'已授权咨询，双方私聊保持独立。')}>同意授权</button>
          </> : <><span className="muted">请先到我的数字员工核实实际权限。</span>
            <button className="secondary" disabled={busy} onClick={() => void call('/reject',{requestId:r.id},'记录已关闭，原有授权不变。')}>关闭待核记录</button></>}
        </div>)}
      </section>}
      <section className="profile">
        <h2>发布到组织广场</h2>
        <p className="muted">仅公开本次员工名称、简介和你的账号。成员需要单独获得咨询授权。</p>
        {publish ? <form onSubmit={event => {
          event.preventDefault()
          void call('/publish', {employeeId: publish.id, note}, '已发布到组织广场。')
        }}>
          <label className="field">待发布员工<select value={publish.id} disabled={busy}
            onChange={event => {pick(event.target.value); describe('')}}>
            {owned.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
          </select></label>
          <label className="field">公开简介<textarea value={note} rows={3} maxLength={180} disabled={busy}
            placeholder="描述适合咨询的问题，请勿填写私有指令或敏感资料" onChange={e => describe(e.target.value)}/></label>
          <button className="primary" disabled={busy || !note.trim()}>确认发布</button>
        </form> : <p>暂无可发布的员工。</p>}
      </section>
      <section className="profile">
        <h2>我的发布</h2>
        <p className="muted">下架会清除待处理的申请。已有咨询授权需在“我的数字员工”单独撤回。</p>
        {state.listings.filter(p => p.owner === data.session.userId).map(p => <div key={p.id} className="colab-row">
          <span>{p.name}</span><button disabled={busy} className="secondary"
            onClick={() => void call('/withdraw',{listingId:p.id},'已下架，已有授权不变。')}>下架</button>
        </div>)}
      </section>
    </>}
    {page === 'run' && <div className="colab-tabs">
      <button aria-pressed={!saved} onClick={()=>{showSaved(false);setSeed([])}}>按次协作</button>
      <button aria-pressed={saved} disabled={checking || submitting} onClick={()=>{
        readVersion.current++
        setReview(undefined)
        discardReuse()
        showSaved(true)
      }}>我的团队</button>
    </div>}
    {page === 'run' && saved && <Teams consultation={consultation} track={track} seenTeams={seenTeams} operation={operation} setOperation={setOperation} key={reload} data={data} label={memberLabel} seed={seed}/>}
    {page === 'run' && !saved && <>
      {!!state?.runs.length && <section className="profile">
        <h2>我最近的协作</h2>
        {state.runs.map(r => <div className="colab-row" key={r.id}>
          <span>{time.format(r.createdAt)}（北京时间）</span>
          <button className="secondary" aria-label={'核对 ' + time.format(r.createdAt) + ' 的结果'}
            aria-pressed={review?.target.kind === 'runs' && review.target.id === r.id}
            onClick={() => void read({kind:'runs',id:r.id})}>核对结果</button>
        </div>)}
      </section>}
      {review && <section className="profile" aria-label="本次协作结果">
        <div className="colab-row colab-review-head">
          <h2>本次协作结果</h2>
          <button className="secondary" aria-disabled={review.phase === 'loading'}
            onClick={() => { if (review.phase !== 'loading') void read(review.target) }}>
            <Glyph name="refresh" size={15}/>刷新本次结果
          </button>
        </div>
        {review.phase === 'submitting' && <Status>正在发起协作，可刷新查看进度。</Status>}
        {review.phase === 'loading' && <Status>正在核对本次结果及权限…</Status>}
        {checking && <Status>正在重新核对协作记录和成员权限…</Status>}
        {review.phase === 'paused' && <p className="muted" role="status">请刷新本次结果以重新核对权限。</p>}
        {review.phase === 'error' && <p className="problem" role="alert">{review.error} 请刷新本次结果或查看最近的协作。</p>}
        {review.phase === 'ready' && <>
          <p className="muted" role="status">本次结果已更新。</p>
          {listed ? <div className="colab-row">
            <span className="muted">{started ? '请先清空本次草稿，再复用成员。' : '仅带入成员和牵头顺序。共同问题和分工留空。'}</span>
            <button className="secondary" disabled={busy || submitting || started}
              onClick={() => void checkTeam(prior,false)}>复用成员</button>
          </div> : <p className="muted">仅可复用最近记录中均已答复且仍可咨询的完整队伍，限 2 到 4 人。</p>}
          <Answers result={review.result} memberLabel={memberLabel}/>
        </>}
      </section>}
      <section className="profile">
        <h2 ref={form} tabIndex={-1}>选择 2 到 4 位员工</h2>
        <p className="muted">第一位牵头。每位员工只收到共同问题和自己的分工，各自新建私聊，不相互传递回答。</p>
        {team && <p role="status" className="colab-notice">已带入成员。请重新输入共同问题，可另填分工。刷新、切换记录、离开页面或核验失败将清空本次草稿。</p>}
        <fieldset disabled={busy || submitting || checking}>
          <div className="colab-members">{data.employees.map(e => <button key={e.id} aria-pressed={!!member(e.id)}
            disabled={members.length >= 4 && !member(e.id)} onClick={() => toggle(e.id)}>
            <Glyph name={member(e.id) ? 'check' : 'add'} size={15}/>{e.name}</button>)}</div>
          {data.employees.length < 2 && <p>可用员工不足，请先申请咨询权限或创建数字员工。</p>}
          {members.map((m,i) => <div className="colab-member" key={m.employeeId}>
            <label className="field">{i ? '协作' : '牵头'} · {name(m.employeeId)}
              <input placeholder="本次分工（选填）" maxLength={300} value={m.focus} onChange={e =>
                choose(members.map(item => item === m ? {...m, focus:e.target.value} : item))}/></label>
            {i > 0 && <button className="text-btn" onClick={() => choose([m,...members.filter(a => a !== m)])}>设为牵头</button>}
          </div>)}
          <CommonQuestion text={text} error={draft.correction} placeholder="只填写允许发送给所有已选员工的内容"
            change={text=>setDraft({...draft,text,confirmed:false,correction:undefined})}/>
          {team && <label className="colab-confirm">
            <input type="checkbox" checked={confirmed} disabled={members.length < 2 || !text.trim()}
              onChange={e => setDraft({...draft,confirmed:e.target.checked})}/>
            我已核对本次成员、分工和共同问题，确认分别发送。
          </label>}
          <div className="colab-row">
            <span className="muted">{data.session.mode === 'dsh' ? '远程调用可能产生费用。' : '本次使用资料摘录。'}
              {members.length} 位员工独立答复，仅本人可见。</span>
            {members.length>=2 && <button className="secondary" onClick={()=>{
              setSeed(members); setDraft(empty); setReview(undefined); readVersion.current++; showSaved(true)
            }}>另存为团队</button>}
            {started && <button className="text-btn" onClick={() => setDraft(empty)}>清空本次草稿</button>}
            <button className="primary" disabled={!ready} onClick={() => team ? void checkTeam(team,true) : void submit()}>
              发起协作</button>
          </div>
        </fieldset>
      </section>
    </>}
  </div>
}


type Label = (id:string)=>string | undefined
function Answers({result,memberLabel}:{result:Result;memberLabel:Label}) {
  return <>          {result.answers.map((a,i) => a.status === 'ready'
            ? <details key={i + ':' + a.employeeId} className="colab-answer">
              <summary><Glyph name="down" size={14}/>{a.lead ? '牵头' : '协作'} · {memberLabel(a.employeeId) ?? '已不可用的员工'} · 已答复</summary>
              <dl>
                <dt>问题</dt><dd className="colab-copy">{a.question}</dd>
                <dt>答复</dt><dd className="colab-copy">{a.text}</dd>
                {!!a.sources.length && <><dt>依据</dt><dd><ul>{a.sources.map((source,i) => <li key={i}>{source}</li>)}</ul></dd></>}
              </dl>
            </details>
            : 'employeeId' in a && memberLabel(a.employeeId)
              ? <div key={a.employeeId} className="colab-answer colab-progress">
                <strong>{a.lead ? '牵头' : '协作'} · {memberLabel(a.employeeId)} · {progress[a.status]}</strong>
                <p className="muted">{guidance[a.status]}</p>
              </div>
              : <p key={i} className="colab-answer muted">{status[a.status]}</p>)}
  </>
}

type TeamOperation={
  path:string
  version:number
  config?:{name:string;members:Member[]}
} & ({id:string} | {id?:undefined;before:ReadonlySet<string>;candidate?:string})
type Receipt=Pick<TeamSummary,'id'|'version'>
function validReceipt(value:Receipt,op:TeamOperation) {
  return typeof value?.id==='string' && (op.id!==undefined ? value.id===op.id :
    !op.before.has(value.id) && (!op.candidate || op.candidate===value.id) &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.id)) &&
    Number.isSafeInteger(value.version) && value.version===op.version
}
function summary(team:TeamSummary) {
  return typeof team?.id==='string' && /^[a-zA-Z0-9_-]{1,80}$/.test(team.id) &&
    typeof team.name==='string' && !!team.name.trim() && team.name.length<=60 &&
    Number.isSafeInteger(team.version) && team.version>0
}
function denied(error:unknown){
  return needsLogin(error) || error instanceof ApiError && (error.status===401 || error.status===403)
}

// request 不提供取消参数。只限制等待，不推断服务端已停止，也不让迟到响应继续刷新。
async function bounded<T>(work:Promise<T>,limit=10000){
  let timer:ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work,new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>reject(Error('等待超时，请刷新后核对。')),limit)
    })])
  } finally {clearTimeout(timer)}
}

type Consultation={path:string; before:Set<string>; questions:{id:string;question:string}[]; runId?:string}
const runKey=(id:unknown):id is string=>typeof id==='string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)
function describeOperation(value:OperationReceipt,key:string){
  if(value?.requestId!==key || !runKey(value.id) || !Number.isSafeInteger(value.version) || value.version<1 ||
    !Number.isSafeInteger(value.currentVersion) || value.currentVersion<value.version ||
    (value.dissolved===true ? Object.keys(value).length!==5 || value.currentVersion<2 :
      value.dissolved!==false || Object.keys(value).length!==6 || typeof value.currentName!=='string' ||
      !value.currentName.trim() || value.currentName.length>60))throw Error()
  return '配置操作原请求编号「'+key+'」 · 团队编号 '+value.id+' · 操作版本 v'+value.version+
    ' · 当前版本 v'+value.currentVersion+' · '+(value.dissolved?'当前已解散':'当前名称「'+value.currentName+'」')+
    '。现状仅供核对，无法据此判断当时的操作内容。'
}
const previewLifetime=120000
const clockTolerance=10000
type LocalPreview={receipt:Preview;started:number;wall:number;limit:number}
function usablePreview(value:LocalPreview){
  // 单调时钟防回拨。部分浏览器在系统休眠期间暂停计时，同时检查本地经过的墙钟时间。
  return Math.max(performance.now()-value.started,Date.now()-value.wall)<value.limit
}
function receivePreview(receipt:Preview,started:number,wall:number):LocalPreview{
  const now=Date.now()
  if(typeof receipt?.preview!=='string' || !/^[a-f0-9]{64}$/.test(receipt.preview) ||
    !(receipt.previous==='' || runKey(receipt.previous)) || Object.keys(receipt).length!==3 ||
    !Number.isSafeInteger(receipt.expires) || receipt.expires<=now ||
    receipt.expires>now+previewLifetime+clockTolerance)throw Error()
  // 正常期限由服务端签发并验期。明显较短的期限按原值收紧，不向后补足。
  const remaining=receipt.expires-wall
  const limit=remaining<previewLifetime-clockTolerance?remaining:previewLifetime
  const value={receipt,started,wall,limit}
  if(!usablePreview(value))throw Error()
  return value
}
// 服务端按原顺序返回具名项，最后按状态合并匿名项。不可用总行数推算匿名人数。
function validResult(value:Result,expected?:Consultation,id?:string){
  if(!runKey(value?.id) || Object.keys(value).length!==2 || (id && value.id!==id) || expected?.before.has(value.id) ||
    (expected?.runId && value.id!==expected.runId) || !Array.isArray(value.answers) ||
    !value.answers.length || value.answers.length>(expected?.questions.length??4))return false
  const seen=new Set<string>(), anonymous=new Set<string>()
  let last=-1
  for(const item of value.answers){
    if(!item || typeof item!=='object')return false
    if(!('employeeId' in item)){
      if(!['waiting','review','failed','hidden'].includes(item.status) ||
        Object.keys(item).length!==1 || anonymous.has(item.status))return false
      anonymous.add(item.status)
      continue
    }
    if(anonymous.size || typeof item.employeeId!=='string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(item.employeeId) ||
      seen.has(item.employeeId) || typeof item.lead!=='boolean' || (item.lead && seen.size))return false
    seen.add(item.employeeId)
    const position=expected?.questions.findIndex(q=>q.id===item.employeeId)
    if(position!==undefined){
      if(position<=last || item.lead!==(position===0))return false
      last=position
    }
    if(item.status==='ready'){
      if(Object.keys(item).length!==6 || typeof item.question!=='string'||!item.question.trim()||typeof item.text!=='string'||!item.text.trim()||
        !Array.isArray(item.sources)||!item.sources.every(s=>typeof s==='string')||
        (expected && item.question!==expected.questions[last].question))return false
    }else if(!['waiting','review','failed'].includes(item.status) || Object.keys(item).length!==3)return false
  }
  return anonymous.size>0 || ((!expected || seen.size===expected.questions.length) && seen.size>=2 &&
    'lead' in value.answers[0] && value.answers[0].lead)
}

function Teams({data,label,seed,operation,setOperation,seenTeams,consultation,track}:{
  consultation?:Consultation;track:(value?:Consultation)=>void
  seenTeams:{current:Set<string>}
  data:Workspace;label:Label;seed:Member[];operation?:TeamOperation;setOperation:(op?:TeamOperation)=>void
}) {
  const [list,setList]=useState<TeamSummary[]>([])
  const [runs,setRuns]=useState<Plaza['runs']>([])
  const [team,select]=useState<SavedTeam>()
  const [name,rename]=useState('')
  const [members,choose]=useState(seed)
  const [lead,setLead]=useState(!!seed.length)
  const [mode,show]=useState<'edit'|'view'|'diff'|'stop'|'history'>(seed.length?'edit':'view')
  const [text,ask]=useState('')
  const [correction,setCorrection]=useState('')
  const [preview,inspect]=useState<LocalPreview>()
  const [result,display]=useState<Result>()
  const [original,setOriginal]=useState('')
  const originalField=useRef<HTMLInputElement>(null)
  const originalButton=useRef<HTMLButtonElement>(null)
  const [configKey,setConfigKey]=useState('')
  const [configReport,reportConfig]=useState('')
  const configField=useRef<HTMLInputElement>(null)
  const configButton=useRef<HTMLButtonElement>(null)
  const pending=operation?.path??consultation?.path
  const [message,notify]=useState('')
  const [busy,wait]=useState(false)
  const confirm=useRef<HTMLButtonElement>(null)
  const previewButton=useRef<HTMLButtonElement>(null)
  const question=useRef<HTMLTextAreaElement>(null)
  const resultButton=useRef<HTMLButtonElement>(null)
  const [failedRun,setFailedRun]=useState<string>()
  const readAgain=useRef<HTMLButtonElement>(null)
  const ticket=useRef(0)
  const locked=useRef(false)
  const reviewTeam=useRef<HTMLButtonElement>(null)
  const dissolveTeam=useRef<HTMLButtonElement>(null)
  const submitTeam=useRef<HTMLButtonElement>(null)
  const retry=useRef<HTMLButtonElement>(null)
  const notice=useRef<HTMLParagraphElement>(null)
  const refreshButton=useRef<HTMLButtonElement>(null)
  // 仅接续本次操作。等待期间即使焦点移走后又落回 body，也尊重用户的选择。
  type FocusTarget=RefObject<HTMLElement|null>
  const recovery=useRef<{n:number;target:FocusTarget} | null>(null)
  function cancelRecovery(){recovery.current=null}
  useLayoutEffect(()=>{
    if(busy || !recovery.current)return
    const {n,target}=recovery.current
    cancelRecovery()
    if(n!==ticket.current || document.hidden)return
    target.current?.focus()
  })
  const call=<T,>(path:string,input?:object)=>request<T>(base+path,input?'POST':'GET',input,data.session.csrf)
  function reset(next?:SavedTeam) {
    setOriginal('')
    setConfigKey('')
    reportConfig('')
    select(next)
    rename(next?.name??'')
    choose(next?.members??[])
    setLead(!!next && !next.lostLead)
    ask('')
    setCorrection('')
    inspect(undefined)
    display(undefined)
    setFailedRun(undefined)
    show('view')
  }
  function clearView(){
    reset()
    setList([])
    setRuns([])
  }
  async function refreshList(n:number) {
    const [teams,history]=await bounded(Promise.all([call<TeamSummary[]>('/teams'),call<Plaza['runs']>('/team-runs')]))
    if(n!==ticket.current)return
    if(!Array.isArray(teams)||!teams.every(summary)||!Array.isArray(history)||
      !history.every(r=>runKey(r?.id) && Number.isSafeInteger(r.createdAt) && Math.abs(r.createdAt)<=8.64e15))throw Error('团队列表不完整，请刷新。')
    for(const team of teams)seenTeams.current.add(team.id)
    setList(teams)
    setRuns(history)
    return teams
  }
  async function perform(action:(n:number)=>Promise<unknown>,keepNotice=false) {
    if(locked.current) return
    const n=++ticket.current
    locked.current=true
    wait(true)
    if(!keepNotice)notify('')
    try {await action(n)}
    catch(error) {
      if(n===ticket.current){
        if(denied(error))cancelRecovery()
        clearView()
        notify(reason(error))
      }
    } finally {
      if(n===ticket.current){locked.current=false;wait(false)}
    }
  }
  useLayoutEffect(()=>{
    void perform(refreshList)
    function suspend(){
      cancelRecovery()
      ticket.current++
      locked.current=false
      wait(false)
      clearView()
      notify('请刷新团队，重新核对当前权限。')
    }
    function visibility(){if(document.hidden)suspend();else void perform(refreshList)}
    document.addEventListener('focusin',cancelRecovery)
    document.addEventListener('pointerdown',cancelRecovery,true)
    window.addEventListener('blur',cancelRecovery)
    document.addEventListener('visibilitychange',visibility)
    window.addEventListener('pagehide',suspend)
    window.addEventListener('offline',suspend)
    return ()=>{
      ticket.current++
      locked.current=false
      cancelRecovery()
      document.removeEventListener('focusin',cancelRecovery)
      document.removeEventListener('pointerdown',cancelRecovery,true)
      window.removeEventListener('blur',cancelRecovery)
      document.removeEventListener('visibilitychange',visibility)
      window.removeEventListener('pagehide',suspend)
      window.removeEventListener('offline',suspend)
    }
  },[])
  async function detail(id:string) {
    const current=await bounded(call<SavedTeam>('/teams/'+id))
    if(!summary(current)||current.id!==id||!Array.isArray(current.members)||
      !current.members.every(m=>typeof m?.employeeId==='string' && typeof m.focus==='string')||
      !Number.isSafeInteger(current.unavailable)||typeof current.lostLead!=='boolean')
      throw Error('团队详情不完整，请刷新。')
    return current
  }
  async function load(n:number,id:string) {
    const current=await detail(id)
    if(n===ticket.current) reset(current)
  }
  async function reconcile(n:number,op:TeamOperation,input?:object){
    if(document.activeElement===(input?submitTeam:retry).current)recovery.current={n,target:retry}
    function report(text:string,target:FocusTarget|null){
      if(recovery.current?.n===n)recovery.current=target?{n,target}:null
      notify(text)
    }
    clearView()
    let receipt:Receipt
    let writing=!!input
    try {
      const writePath=op.config?'/save':'/dissolve'
      receipt=await bounded(call<Receipt>(input?writePath:op.path,input))
      if(n!==ticket.current)return
      if(!validReceipt(receipt,op))throw Error()
      // 新建前不知道服务端分配的编号。只有合法的新编号才主动按本人原键比对一次。
      if(input && op.id===undefined){
        writing=false
        const expected={...op,candidate:receipt.id}
        setOperation(expected)
        receipt=await bounded(call<Receipt>(op.path))
        if(n!==ticket.current)return
        if(!validReceipt(receipt,expected))throw Error()
      }
    } catch(error){
      if(n!==ticket.current)return
      if(writing && error instanceof ApiError && (error.status===400 && error.code==='INVALID_INPUT' ||
          error.status===409 && error.code==='COLLABORATION_CHANGED')){
        setOperation()
        report('本次操作被拒绝，请刷新团队后重新核对配置。',refreshButton)
      }else if(denied(error))report('当前无权核对，请重新确认登录和权限。',null)
      else report('尚未取得匹配的团队操作回执。请核对原请求，仍无结果时保留编号联系管理员。',retry)
      return
    }
    seenTeams.current.add(receipt.id)
    const confirmed=(!op.config?'团队已解散，原私聊保留。':'已保存团队。')+'操作版本 v'+receipt.version+'。'
    notify(confirmed+'正在刷新团队。')
    try {
      const teams=await refreshList(n)
      if(!teams || n!==ticket.current)return
      const listed=teams.find(t=>t.id===receipt.id)
      if(!op.config){
        if(listed)throw Error()
        report(confirmed,notice)
        return
      }
      const current=await detail(receipt.id)
      if(n!==ticket.current)return
      if(current.version<receipt.version)throw Error()
      if(current.version>receipt.version){
        report(confirmed+'当前团队为 v'+current.version+'，请刷新后查看最新配置。',refreshButton)
        return
      }
      const {name,members}=op.config
      if(!listed || listed.version!==receipt.version || listed.name!==name || current.name!==name ||
        current.lostLead || current.unavailable!==0 || current.members.length!==members.length ||
        current.members.some((m,i)=>m.employeeId!==members[i].employeeId || m.focus.trim()!==members[i].focus))throw Error()
      reset(current)
      report(confirmed+'每次咨询都将新开私聊。',notice)
    } catch(error){
      if(n!==ticket.current)return
      clearView()
      if(denied(error))report(confirmed+'当前无权查看配置，请核对权限。',null)
      else report(confirmed+'最新配置未能核实，请刷新团队，勿重复提交。',refreshButton)
    } finally {
      // 刷新期间离页时，返回后仍能按原编号只读核对。
      if(n===ticket.current)setOperation()
    }
  }
  function redirect(n:number,target:FocusTarget){
    if(recovery.current?.n===n)recovery.current.target=target
  }
  const canLookup=!pending && !failedRun && !text && !preview && (mode==='view'||mode==='history')
  const key=original.trim()
  const validKey=/^[a-zA-Z0-9_-]{1,80}$/.test(key)
  const configId=configKey.trim()
  const validConfigId=/^[a-zA-Z0-9_-]{1,80}$/.test(configId)
  function lookupConfig(){
    if(!canLookup || !validConfigId || busy)return
    void perform(async n=>{
      if(document.activeElement===configField.current || document.activeElement===configButton.current)
        recovery.current={n,target:configField}
      reset()
      setOriginal(original)
      setConfigKey(configId)
      try {
        const receipt=await bounded(call<OperationReceipt>('/operation-receipts/'+configId))
        if(n!==ticket.current)return
        reportConfig(describeOperation(receipt,configId))
      } catch(error){
        if(n!==ticket.current)return
        if(denied(error)){
          clearView()
          cancelRecovery()
          notify('当前无权核对配置操作，请确认登录和权限。请勿重复提交。')
          return
        }
        const reason=error instanceof ApiError && error.status===404?'未查到':'未能核实'
        reportConfig(reason+'配置操作原请求编号「'+configId+'」。无法确认是否提交，请勿重复提交。请核对编号或联系管理员。')
      }
    },true)
  }
  function lookup(){
    if(!canLookup || !validKey || busy)return
    void perform(async n=>{
      if(document.activeElement===originalField.current || document.activeElement===originalButton.current)
        recovery.current={n,target:originalField}
      reset()
      setOriginal(key)
      try {
        const receipt=await bounded(call<{requestId:string;result:Result}>('/team-receipts/'+key))
        if(n!==ticket.current)return
        if(receipt?.requestId!==key || Object.keys(receipt).length!==2 || !validResult(receipt.result))throw Error()
        display(receipt.result)
        show('history')
        redirect(n,resultButton)
      } catch(error){
        if(n!==ticket.current)return
        const warning='远程咨询可能已计费，请勿重复提交。'
        if(denied(error)){
          clearView()
          cancelRecovery()
          notify('当前无权核对，请确认登录和权限。'+warning)
          return
        }
        const reason=error instanceof ApiError && error.status===404?'未查到该请求。':'未能核实该请求。'
        notify('本次核对的原请求编号「'+key+'」。'+reason+warning+'请核对编号，仍查不到时联系管理员。')
      }
    })
  }
  function check(path:string,button:HTMLButtonElement){
    void perform(async n=>{
      if(operation && path===operation.path)return reconcile(n,operation)
      if(document.activeElement===button)recovery.current={n,target:resultButton}
      if(consultation && path===consultation.path)return resolveRun(n,consultation)
      const id=path.slice('/team-runs/'.length)
      reset()
      try {
        const answer=await bounded(call<Result>(path))
        if(n!==ticket.current)return
        if(!validResult(answer,undefined,id))throw Error()
        display(answer)
        show('history')
      } catch(error){
        if(n!==ticket.current)return
        if(denied(error)){clearView();cancelRecovery();notify('当前无权查看该记录。');return}
        setFailedRun(id)
        redirect(n,readAgain)
        notify(error instanceof ApiError && error.status===404?'未查到该记录。':'本次结果未能核实，请稍后再查。')
      }
    })
  }
  async function resolveRun(n:number,op:Consultation,input?:object){
    reset()
    let answer:Result
    try {
      // 成员并行调用，运行器最长 75 秒。按协作服务转待核对的时限结束页面等待。
      answer=await bounded(call<Result>(input?'/team-run':op.path,input),input?150000:10000)
      if(n!==ticket.current)return
      if(!validResult(answer,op))throw Error()
    } catch(error){
      if(n!==ticket.current)return
      clearView()
      if(denied(error)){
        cancelRecovery()
        notify('当前无权核对，请确认登录和权限。')
      }else if(input && error instanceof ApiError && (
        error.status===400 && ['INVALID_INPUT','COLLABORATION_CORRECTION'].includes(error.code) ||
        error.status===409 && error.code==='IN_PROGRESS')){
        track()
        redirect(n,refreshButton)
        notify('本次咨询被拒绝，未登记。请刷新团队并核对已有咨询。')
      }else{
        redirect(n,retry)
        notify(!input && error instanceof ApiError && error.status===404 && error.code==='NOT_FOUND'
          ?'暂未查到原请求，不能确认未提交。请稍后再核对。':'尚未核实本次咨询结果，请按原编号核对。')
      }
      return
    }
    if(input){
      track({...op,runId:answer.id})
      try {await refreshList(n)}
      catch(error){
        if(n!==ticket.current)return
        clearView()
        if(denied(error)){cancelRecovery();notify('当前无权查看结果，请核对权限。')}
        else {redirect(n,retry);notify('已收到结果，团队列表刷新失败，请核对原请求。')}
        return
      }
      if(n!==ticket.current)return
    }
    track()
    display(answer)
    show('history')
    redirect(n,resultButton)
  }
  const identity=team?{id:team.id,version:team.version}:{}
  const normalized=members.map(m=>({...m,focus:m.focus.trim()}))
  const draft={...identity,members:normalized,text:text.trim()}
  function save(stop:boolean) {
    if(pending || (stop && !team))return
    void perform(async n=>{
      const requestId=crypto.randomUUID()
      const config=stop?undefined:{name:name.trim(),members:normalized}
      const op:TeamOperation={path:'/operations/'+requestId,config,version:(team?.version??0)+1,
        ...team?{id:team.id}:{before:new Set(seenTeams.current)}}
      setOperation(op)
      await reconcile(n,op,{requestId,...identity,...config})
    })
  }
  async function prepare(n:number){
    if(!team || pending)return
    if(document.activeElement===previewButton.current || document.activeElement===document.body)recovery.current={n,target:confirm}
    setCorrection('')
    try {
      const started=performance.now(),wall=Date.now()
      const value=await bounded(call<Preview>('/preview',draft))
      if(n!==ticket.current)return
      inspect(receivePreview(value,started,wall))
    } catch(error){
      if(n!==ticket.current)return
      reset()
      redirect(n,refreshButton)
      const failure='预览失败，咨询未提交。'
      if(denied(error)){clearView();cancelRecovery();notify(failure+'当前无权查看。');return}
      if(error instanceof ApiError && [404,409].includes(error.status??0)){
        notify(failure+'请刷新后重新选择团队。')
        return
      }
      try {
        const current=await detail(team.id)
        if(n!==ticket.current)return
        if(current.version!==team.version || current.name!==team.name || current.lostLead || current.unavailable!==0 ||
          current.members.length!==members.length || current.members.some((m,i)=>
            m.employeeId!==members[i].employeeId || m.focus!==members[i].focus))throw Error()
        reset(current)
        ask(text)
        if(correctionError(error))setCorrection(error.message)
        redirect(n,correctionError(error)?question:previewButton)
        notify(failure+'已保留问题，请重新预览。')
      } catch(checkError){
        if(n!==ticket.current)return
        clearView()
        if(denied(checkError))cancelRecovery()
        notify(failure+'无法核实权限和原配置，请刷新团队。')
      }
    }
  }
  function send(){
    if(!preview || pending)return
    if(!usablePreview(preview)){
      inspect(undefined)
      notify('预览已过期，咨询未提交。请重新预览。')
      if(document.activeElement===confirm.current)recovery.current={n:ticket.current,target:previewButton}
      return
    }
    void perform(async n=>{
      if(document.activeElement===confirm.current)recovery.current={n,target:retry}
      const requestId=crypto.randomUUID()
      const before=new Set(runs.map(r=>r.id))
      before.add(preview.receipt.previous)
      const questions=normalized.map(({employeeId:id,focus},i)=>({
        id,question:draft.text+'\n\n'+(i?'协作意见':'牵头建议，请独立给出主要判断和下一步')+(focus?'。本次分工为'+focus:'')
      }))
      const op={path:'/team-requests/'+requestId,before,questions}
      track(op)
      await resolveRun(n,op,{...draft,...preview.receipt,requestId})
    })
  }
  const before=team?.members??[]
  const find=(id:string)=>members.find(m=>m.employeeId===id)
  const changes=[
    ...(team && team.name!==name.trim()?['名称改为 '+name.trim()]:[]),
    ...(team?.unavailable?['移除已失效的成员']:[]),
    ...before.filter(m=>!find(m.employeeId)).map(m=>'移除 '+label(m.employeeId)),
    ...normalized.flatMap(m=>{
      const was=before.find(a=>a.employeeId===m.employeeId)
      if(!was)return ['新增 '+label(m.employeeId)]
      return was.focus===m.focus?[]:[label(m.employeeId)+' 分工由「'+(was.focus||'默认')+'」改为「'+(m.focus||'默认')+'」']
    }),
    ...(lead && members.length && (team?.lostLead || before[0]?.employeeId!==members[0].employeeId)
      ?['牵头改为 '+label(members[0].employeeId)]:[]),
  ]
  const remote=data.session.mode==='dsh'
  function model(id:string){
    const alias=data.employees.find(e=>e.id===id)?.modelId??data.session.defaultModelId
    return remote?(data.session.models?.find(m=>m.id===alias)?.name??'远程模型'):'资料摘录'
  }
  return <fieldset className="saved-teams" disabled={busy} onKeyDown={e=>{
    if(e.key==='Escape' && !e.nativeEvent.isComposing && !busy){
      if(preview){inspect(undefined);recovery.current={n:ticket.current,target:previewButton}}
      else if(mode==='diff'||mode==='stop'){
        recovery.current={n:ticket.current,target:mode==='diff'?reviewTeam:dissolveTeam}
        show(mode==='diff'?'edit':'view')
      }else reset(team)
    }
  }}>
    {busy && <Status>正在核对团队与协作记录…</Status>}
    {(message || (!busy && result && !list.length)) && <p ref={notice} tabIndex={-1} role="status" className="colab-notice">{message}
      <button ref={refreshButton} className="text-btn" onClick={()=>void perform(n=>{
        if(pending && document.activeElement===refreshButton.current)recovery.current={n,target:retry}
        if(!operation && !failedRun)reset()
        return refreshList(n)
      })}>刷新团队</button></p>}
    {pending && <p className="colab-notice">{consultation && '远程咨询可能已计费，仍查不到时请保留编号联系管理员。'}请勿重复提交。{operation?'配置操作':'首轮'}原请求编号 {pending.split('/').at(-1)}
      <button ref={retry} className="secondary" onClick={e=>check(pending,e.currentTarget)}>核对原请求</button></p>}
    <section className="profile">
      <div className="colab-row colab-review-head"><h2>我的团队</h2>
        <button className="secondary" disabled={!!operation} onClick={()=>{reset();show('edit')}}>新建团队</button></div>
      {canLookup && <div className="colab-row">
        <label className="field">首轮原请求编号<input ref={originalField} value={original} autoComplete="off" spellCheck={false}
          placeholder="输入完整原请求编号" onChange={e=>{
            if(locked.current)return
            setOriginal(e.target.value)
            if(result)display(undefined)
          }} onKeyDown={e=>{
            if(e.key==='Enter' && !e.nativeEvent.isComposing && !e.repeat){e.preventDefault();lookup()}
          }}/></label>
        <button className="secondary" ref={originalButton} disabled={!validKey} onClick={lookup}>按编号核对</button>
        <small>{original && !validKey?'编号为 1 至 80 位字母、数字、下划线或短横线。':'请勿填入结果编号。只查记录，不会重发。'}</small>
      </div>}
      {canLookup && <>
        <div className="colab-row">
          <label className="field">配置操作原请求编号<input ref={configField} value={configKey} autoComplete="off" spellCheck={false}
            placeholder="新建、修改或解散时的编号" onChange={e=>{
              if(locked.current)return
              setConfigKey(e.target.value)
              reportConfig('')
            }} onKeyDown={e=>{
              if(e.key==='Enter' && !e.nativeEvent.isComposing && !e.repeat){e.preventDefault();lookupConfig()}
            }}/></label>
          <button className="secondary" ref={configButton} disabled={!validConfigId} onClick={lookupConfig}>核对配置操作</button>
          <small>{configKey && !validConfigId?'编号为 1 至 80 位字母、数字、下划线或短横线。':'配置与首轮可能同号。这里只查配置，不会重发。'}</small>
        </div>
        {configReport && <p role="status" className="colab-notice">{configReport}</p>}
      </>}
      <div className="colab-members">{list.map(t=><button key={t.id} aria-pressed={team?.id===t.id}
        onClick={()=>void perform(async n=>{reset();await load(n,t.id)})}>{t.name} · v{t.version}</button>)}</div>
      {!team && mode==='view' && <p>保存常用成员和分工，下次只需填写新问题。团队仅本人可见。</p>}
      {mode==='edit' && <>
        <label className="field">团队名称<input value={name} maxLength={60} placeholder="仅本人可见，请勿填写业务原文"
          onChange={e=>rename(e.target.value)}/></label>
        <h3>选择 2 到 4 位员工</h3>
        <div className="colab-members">{data.employees.map(e=><button key={e.id} aria-pressed={!!find(e.id)}
          disabled={!find(e.id)&&members.length===4} onClick={()=>{
            if(find(e.id)){
              if(members[0].employeeId===e.id)setLead(false)
              choose(members.filter(m=>m.employeeId!==e.id))
            }else{
              if(!members.length && !team)setLead(true)
              choose([...members,{employeeId:e.id,focus:''}])
            }
          }}>{label(e.id)}</button>)}</div>
        {!lead && members.length>0 && <p role="status">请指定一位牵头人。</p>}
        {members.map((m,i)=><div key={m.employeeId} className="colab-member">
          <label className="field">{!i&&lead?'牵头':'协作'} · {label(m.employeeId)}
            <input maxLength={300} value={m.focus} placeholder="分工（选填）"
              onChange={e=>choose(members.map(a=>a===m?{...m,focus:e.target.value}:a))}/></label>
          {(!!i||!lead) && <button className="text-btn" onClick={()=>{
            choose([m,...members.filter(a=>a!==m)]);setLead(true)
          }}>设为牵头</button>}
        </div>)}
        <div className="colab-row"><button className="secondary" onClick={()=>reset(team)}>取消</button>
          <button ref={reviewTeam} className="primary" disabled={!name.trim()||!lead||members.length<2||!!pending}
            onClick={()=>show('diff')}>核对团队配置</button></div>
      </>}
      {mode==='stop' && <><p>解散「{name}」后不能再发起咨询，团队历史中的成员将匿名，原私聊保留。已发出的请求可能计费。</p>
        <div className="colab-row"><button className="secondary" onClick={()=>show('view')}>取消</button>
          <button ref={submitTeam} className="primary" disabled={!!pending} onClick={()=>save(true)}>确认解散</button></div></>}
      {(mode==='diff'||(team&&mode==='view')) && <>
        <h3>{name}</h3>
        {mode==='diff' && team && <p className="colab-notice">{changes.join('。')||'配置未变化'}。移除成员后，其团队历史永久匿名，原私聊保留。</p>}
        {mode==='view' && !!team?.unavailable && <p role="status">有成员已失效，请修改团队并重新选择。保存时将移除失效成员。</p>}
        {normalized.map((m,i)=><div className="colab-row" key={m.employeeId}>
          <strong>{!i&&lead?'牵头':'协作'} · {label(m.employeeId)}</strong>
          <span>{m.focus||(!i&&lead?'独立给出主要判断和下一步':'独立提供协作意见')}</span>
          {preview && <small>{model(m.employeeId)} · 新私聊</small>}
        </div>)}
        {mode==='diff'?<div className="colab-row"><button className="secondary" onClick={()=>show('edit')}>返回修改</button>
          <button ref={submitTeam} className="primary" disabled={!!pending} onClick={()=>save(false)}>确认保存团队</button></div>:<>
          <div className="colab-row">
            <button className="secondary" disabled={!!operation} onClick={()=>{ask('');setCorrection('');inspect(undefined);show('edit')}}>修改团队</button>
            <button ref={dissolveTeam} className="text-btn" disabled={!!operation} onClick={()=>{ask('');setCorrection('');inspect(undefined);show('stop')}}>解散团队</button>
          </div>
          {!team?.unavailable && !team?.lostLead && members.length>=2 && members.length<=4 &&
            new Set(members.map(m=>m.employeeId)).size===members.length && <>
            <CommonQuestion controlledFocus={question} text={text} error={correction} placeholder="每人只收到共同问题、自己的角色和分工"
              change={value=>{ask(value);setCorrection('');inspect(undefined)}}/>
            {preview?<><p className="colab-notice">每人分别新开私聊，不共享回答。{remote?'可能分别计费，暂无可靠估价。':'本次仅使用资料摘录。'}</p>
              <button className="primary" ref={confirm} disabled={!!pending} onClick={send}>确认发给 {members.length} 人</button></>
              :<button ref={previewButton} className="primary" disabled={!text.trim()||!!pending} onClick={()=>void perform(prepare)}>预览本次咨询</button>}
          </>}
        </>}
      </>}
    </section>
    {failedRun && <button ref={readAgain} className="secondary"
      onClick={e=>check('/team-runs/'+failedRun,e.currentTarget)}>重新核对本次结果</button>}
    {result && <section className="profile"><h2>本次团队结果</h2>
      <p>结果编号 {result.id}</p>
      <button className="secondary" ref={resultButton} onClick={e=>check('/team-runs/'+result.id,e.currentTarget)}>刷新本次结果</button>
      <Answers result={result} memberLabel={label}/></section>}
    {!!runs.length && <section className="profile"><h2>团队协作记录</h2>
      {runs.map(r=><div key={r.id} className="colab-row"><span>{time.format(r.createdAt)}（北京时间）</span>
        <button className="secondary" onClick={e=>check('/team-runs/'+r.id,e.currentTarget)}>核对结果</button></div>)}</section>}
  </fieldset>
}
