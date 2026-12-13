import {lazy, Suspense, type ComponentType, memo, useEffect, useLayoutEffect, useRef, useState, type FormEvent} from 'react'
import type {Classification,Employee,Library,Material,MaterialVersion,PublicationIntent,Trial,TrialSide} from '../contracts.ts'
import {relations} from '../knowledge/ontology.ts'
import {PolicySummary} from './criteria.tsx'
import * as api from './api.ts'
import type {TrialFeedbackProps} from './schedules.tsx'
import {Avatar, Glyph, IconButton, Modal, Problem, reason, Status} from './ui.tsx'
import {ImportDocument, sourceTitle, type BatchResult, type SingleResult} from './import.tsx'
import {GraphBrowser, GraphEditor} from './graph.tsx'
import {ModelManager, type ModelFeedbackProps} from './models.tsx'

export type Page = 'chat' | 'employees' | 'knowledge' | 'models' | 'workflows' | 'schedules' | 'collaboration'
export type Editor = {
  singleResult?: SingleResult | 'saved'
  batchResult?: BatchResult
  kind: 'employee' | 'source' | 'withdraw' | 'sharing' | 'import' | 'revision' | 'graph' | 'review'
  base?: Employee
  reviewed?: boolean
  profileConflict?: boolean
  sharing?: {name: string; userId: string; grant: boolean; confirmed: boolean}
  owner?: string
  title?: string
  content?: string
  sourceId?: string
  modelId?: string
  welcome?: string
  starters?: string[]
}
type Props = {
  page: Page
  trialFeedback: TrialFeedbackProps
  refresh: () => void
  openThread: (id: string) => void
  data: api.Workspace
  open: (page: Page, employeeId?: string) => void
  start: (id: string) => void
  employeeId: string
  saved: (employee: Employee) => void
  syncModels: (panel: api.ModelPanel) => void
  modelFeedback: ModelFeedbackProps
  withdrawn: () => void
  editor?: Editor
  edit: (next?: Editor) => void
}

// 每个入口独立缓存加载结果。失败的模块可能被浏览器缓存，切页不重复请求。
export function teamPage<P extends object>(name: string, load: () => Promise<ComponentType<P>>) {
  const Page = lazy(async () => {
    try {
      return {default: await load()}
    } catch {
      return {default: () => <div role="alert" className="form-error">
        “{name}”未能加载。可从左侧切换页面或返回对话。刷新会清空未发送的草稿，请先复制保留，再检查网络并手动刷新。仍无法打开时请联系管理员。
      </div>}
    }
  })
  return function TeamPage(props: P) {
    return <Suspense fallback={<Status>正在加载{name}…</Status>}><Page {...props}/></Suspense>
  }
}

const CollaborationPage = teamPage('员工广场与协作', async () => (await import('./collaboration.tsx')).CollaborationPage)
const SchedulesPage = teamPage('定时任务', async () => (await import('./schedules.tsx')).SchedulesPage)
const WorkflowsPage = teamPage('流程与办理', async () => (await import('./workflows.tsx')).WorkflowsPage)

export function employeeEditor(session: api.Session, item?: Employee): Editor {
  return {kind: 'employee', base: item, owner: item?.id, title: item?.name, content: item?.instructions,
    modelId: item ? item.modelId : session.defaultModelId, welcome: item?.welcome, starters: item?.starters}
}

export function ManagementNav({page, open, modelAdmin, team}: Pick<Props, 'page' | 'open'> & {modelAdmin?: boolean; team?: boolean}) {
  return <nav className="rail-body nav" aria-label="管理导航">
    <h2 className="caption">员工管理</h2>
    <button className="nav-item" aria-current={page === 'employees' ? 'page' : undefined} onClick={() => open('employees')}>
      <Glyph name="robot"/>我的数字员工
    </button>
    <h2 className="caption">知识管理</h2>
    <button className="nav-item" aria-current={page === 'knowledge' ? 'page' : undefined} onClick={() => open('knowledge')}>
      <Glyph name="book"/>员工知识库
    </button>
    {team && <>
      <h2 className="caption">协作与执行</h2>
      <button className="nav-item" aria-current={page === 'collaboration' ? 'page' : undefined} onClick={() => open('collaboration')}>
        <Glyph name="team"/>员工广场与协作
      </button>
      <button className="nav-item" aria-current={page === 'workflows' ? 'page' : undefined} onClick={() => open('workflows')}>
        <Glyph name="flow"/>流程与办理
      </button>
      <button className="nav-item" aria-current={page === 'schedules' ? 'page' : undefined} onClick={() => open('schedules')}>
        <Glyph name="clock"/>定时任务
      </button>
    </>}
    {modelAdmin && <>
      <h2 className="caption">组织设置</h2>
      <button className="nav-item" aria-current={page === 'models' ? 'page' : undefined} onClick={() => open('models')}>
        <Glyph name="link"/>模型管理
      </button>
    </>}
  </nav>
}

function Profiles({data, open, start, edit}: Props) {
  return <>
    <div className="section-head">
      <h1>我的数字员工</h1>
      <button className="primary" onClick={() => edit(employeeEditor(data.session))}><Glyph name="add" size={17}/>创建数字员工</button>
    </div>
    {!data.employees.length && <div className="empty">创建第一位数字员工后，即可添加知识并发起对话。</div>}
    <div className="profiles">
      {data.employees.map(item => {
        const member = item.access === 'member'
        const modelId = item.modelId ?? data.session.defaultModelId
        const model = data.session.models?.find(option => option.id === modelId)
        return <article key={item.id} className="profile" aria-label={item.name}>
          <div className="profile-head"><Avatar/><h2>{item.name}</h2>
            {member ? <span className="mode">仅可咨询</span> :
              <IconButton label={'编辑' + item.name} icon="edit" onClick={() => edit(employeeEditor(data.session, item))}/>}
          </div>
          {!member && (data.session.models || modelId) && (model
            ? <p className="profile-model">对话模型 · {!item.modelId && '跟随组织默认 · '}{model.name}</p>
            : <p className="warning">{!data.session.models?.length ? '暂无可用模型，请联系管理员。'
              : modelId ? '原模型已不可用，请编辑员工并重新选择。' : '请编辑员工并选择对话模型。'}</p>)}
          <p className="instructions">{member ? '你可以发起私聊。配置和知识由该员工的所有者管理。' : item.instructions}</p>
          <div className="profile-foot">
            {!member && <button className="text-btn" onClick={() => open('knowledge', item.id)}><Glyph name="book" size={16}/>知识库</button>}
            {!member && api.isTeam(data.session) && <button className="text-btn"
              onClick={() => edit({kind: 'sharing', owner: item.id})}>授权咨询</button>}
            <button className="secondary" onClick={() => start(item.id)}><Glyph name="chat" size={16}/>发起对话</button>
          </div>
        </article>
      })}
    </div>
  </>
}

function version({id,generation,revision}:Material):MaterialVersion {
  return {id,generation,revision}
}

function Evidence({side}:{side:TrialSide}) {
  if (side.reason) return <p>{side.reason} {side.scopes?.join('、') || side.choice?.values.join('、')}</p>
  if (!side.sources.length) return <p className="muted">没有可引用的依据</p>
  return <ol>{side.sources.map(s=><li key={s.id}><strong>{s.title}</strong><p className="prose">{s.content}</p></li>)}</ol>
}

function Audience({names,future}:{names:string[];future:boolean}) {
  const label=(future?'发布后可咨询':'当前可咨询')+' · 本人'
  if (names.length<=3) return <span>{[label,...names.slice(1)].join('、')}</span>
  return <details><summary>{label}等 {names.length} 人</summary>{names.slice(1).join('、')}</details>
}
const pendingKey=(id:string)=>'sispace:publication:pending:'+id
type ReviewPart={index:number;content:string;annotation:string}
function reviewParts(parts:Material['current']):ReviewPart[] {
  return parts.map(({content,graph},index)=>({
    content,index,
    // 对象字段、事实与别名的排列不影响标注。保留原句、业务标识和所有条件。
    annotation:JSON.stringify((graph?.facts ?? []).map(f=>JSON.stringify([
      f.subject,f.subjectId,f.relation,f.object,f.objectId,f.scope,f.quote,
      [...f.aliases].sort(),Object.entries(f.policy ?? {}).sort(),
    ])).sort()),
  }))
}

function revisionChanges(current:Material['current'],draft:Material['current'],classificationChanged:boolean) {
  const before=reviewParts(current),after=reviewParts(draft)
  const pairs=new Map<ReviewPart,ReviewPart>()
  const used=new Set<ReviewPart>()
  // 每份至多 24 段。先锁定唯一的同文同标注，再核对剩余同文，不能用段号或版本内 ID 猜配。
  for (const exact of [true,false]) {
    const left=before.filter(p=>!pairs.has(p)),right=after.filter(p=>!used.has(p))
    for (const part of left) {
      const matches=(p:ReviewPart)=>p.content===part.content && (!exact || p.annotation===part.annotation)
      const candidates=right.filter(matches)
      if (candidates.length===1 && left.filter(matches).length===1) {
        pairs.set(part,candidates[0])
        used.add(candidates[0])
      }
    }
  }
  const removed=before.filter(p=>!pairs.has(p)),added=after.filter(p=>!used.has(p))
  const ambiguous=removed.some(p=>added.some(q=>p.content===q.content))
  const matched=Array.from(pairs,([old,next])=>({old,next}))
    .sort((a,b)=>a.old.index-b.old.index)
  const changes=matched.map(({old,next})=>{
    const labels:string[]=[]
    if (old.annotation!==next.annotation) labels.push('标注或范围变化')
    if (classificationChanged) labels.push('分类变化')
    if (matched.some(m=>(old.index-m.old.index)*(next.index-m.next.index)<0))
      labels.push(labels.length?'顺序变化':'仅顺序变化')
    return {old,next,label:labels.join('、')}
  }).filter(row=>row.label)
  const rows:{old?:ReviewPart;next?:ReviewPart;label:string}[]=[
    ...removed.map(old=>({old,label:'移除'})),...added.map(next=>({next,label:'新增'})),...changes,
  ]
  return {ambiguous,groups:Map.groupBy(rows,row=>row.label)}
}

const ReviewSections=memo(function ReviewSections({item,draft,kind,question}:{
  item:Material;draft:NonNullable<Material['draft']>;kind:Classification|'';question:React.RefObject<HTMLInputElement|null>
}) {
  const pair=useRef<HTMLDivElement>(null)
  const origin=useRef<HTMLButtonElement>(null)
  const [target,select]=useState('')
  const restricted=kind==='restricted'
  const changed=!!kind && restricted!==item.restricted
  const {groups,ambiguous}=revisionChanges(item.current,draft.parts,changed)
  function locate(key:string,button:HTMLButtonElement) {
    const details=pair.current?.querySelector<HTMLDetailsElement>('[data-part="'+key+'"]')
    if (!details) return
    origin.current=button
    select(key)
    details.open=true
    details.querySelector('summary')?.focus({preventScroll:true})
    details.scrollIntoView?.({block:'start'})
  }
  return <>
    {!!item.current.length && <section className="revision-diff" aria-label="整份资料变化">
      <strong>整份资料变化</strong>
      <span className="caption" aria-live="polite">{!kind?'待选择资料分类':changed?
        restricted?'普通资料 → 限定资料':'限定资料 → 普通资料':'分类不变'}</span>
      <button className="text-btn" onClick={()=>question.current?.focus()}>跳到试查问题</button>
      {ambiguous && <p className="caption">重复原文无法唯一对应，已分列为移除和新增。</p>}
      {!groups.size && <p className="caption">原文、标注和段落顺序未变。</p>}
      <div className="revision-list">
        {Array.from(groups,([label,rows])=><div key={label}>
          <strong>{label} {rows.length}</strong>
          <ul>{rows.map(({old,next})=><li key={old?.index+'-'+next?.index}>
            <span>{Array.from((old ?? next)!.content.trim().slice(0,72)).slice(0,36).join('')}</span>
            {old && <button className="text-btn" onClick={e=>locate('0-'+old.index,e.currentTarget)}>现行第 {old.index+1} 段</button>}
            {next && <button className="text-btn" onClick={e=>locate('1-'+next.index,e.currentTarget)}>草稿第 {next.index+1} 段</button>}
          </li>)}</ul>
        </div>)}
      </div>
      <p className="caption">按原文逐字核对，改写分列为移除和新增。实际引用请在下方试查。</p>
    </section>}
    <div ref={pair} className="publication-pair">
      {[item.current,draft.parts].map((parts,i)=><section key={i}>
        <strong>{i?'待发布':'当前生效'} · {parts.length} 段</strong>
        {parts.map((p,n)=><details key={p.id} data-part={i+'-'+n}>
          <summary>第 {n+1} 段 · {i&&!kind?'待分类':(i?restricted:item.restricted)?
            p.graph?'按关系引用':'排除，未标注':'可按全文查询'}</summary>
          {target===i+'-'+n && <button className="text-btn" onClick={()=>origin.current?.focus()}>返回变化清单</button>}
          <p className="prose" tabIndex={0}>{p.content}</p>
          {p.graph?.facts.map((f,j)=><div className="caption" key={j}>
            {f.scope || '未限定范围'} · {f.subject} {f.subjectId} → {relations[f.relation]?.label ?? f.relation} → {f.object} {f.objectId}
            {!!f.aliases.length && <p>别名 · {f.aliases.join('、')}</p>}
            {f.policy && <PolicySummary policy={f.policy}/>}
            <p>原句 · {f.quote}</p>
          </div>)}
        </details>)}
      </section>)}
    </div>
  </>
})

function Review({employee,item,audience,withdraw,close,done}:{
  employee:Employee;item:Material;audience:string[];withdraw:boolean;close:()=>void
  done:(changed:boolean,message?:string)=>void
}) {
  const draft=item.draft
  const [kind,choose]=useState<Classification|''>(draft?.classification ?? '')
  const [savedKind,setSavedKind]=useState(draft?.classification)
  const result=useRef<HTMLHeadingElement>(null)
  const input=useRef<HTMLInputElement>(null)
  const [question,ask]=useState('')
  const [base,setBase]=useState(version(item))
  const [trial,show]=useState<Trial>()
  const [allowed,allow]=useState(false)
  const [busy,wait]=useState(false)
  const [error,fail]=useState('')
  const [pending,setPending]=useState<PublicationIntent>()
  const [retry,enable]=useState(false)
  const [discard,confirmDiscard]=useState(false)
  useEffect(()=>{
    if (trial && !busy && !pending && result.current) {
      result.current.focus({preventScroll:true})
      result.current.scrollIntoView?.({block:'start'})
    }
  },[trial,busy,pending])
  const restricted=kind==='restricted'
  const title=sourceTitle((withdraw?item.current:draft!.parts)[0])
  function reset() {show(undefined);allow(false);fail('')}
  async function run(action:()=>Promise<void>) {
    if (busy) return
    wait(true);fail('')
    try {await action()} catch(e) {
      if (e instanceof api.ApiError && ['NOT_FOUND','FORBIDDEN'].includes(e.code)) return done(false)
      fail(reason(e))
    } finally {wait(false)}
  }
  async function compare() {
    reset()
    let target=base
    if (kind && savedKind!==kind) {
      target=(await api.saveDraft(employee.id,{kind:'classification',base,classification:kind})).base
      setBase(target)
      setSavedKind(kind)
    }
    const check=await api.trial(employee.id,target,question)
    if (check.revision!==target.revision) return done(false,'同一正文已有受限版本，已改为限定资料。请重新核对。')
    if (!kind || check.classification!==kind) return fail('资料分类已变化。请关闭窗口后重新核对。')
    show(check)
  }
  async function submit(lookup:boolean) {
    const intent:PublicationIntent=pending ?? {...base,key:crypto.randomUUID(),confirmed:true,
      ...(withdraw ? {action:'withdraw'} : {action:'publish',token:trial!.token,expanded:allowed})}
    try {
      window.sessionStorage.setItem(pendingKey(employee.id),JSON.stringify(intent))
      const receipt=await api.publication(employee.id,intent,lookup)
      window.sessionStorage.removeItem(pendingKey(employee.id))
      if (receipt.committed===null) {
        enable(true)
        return fail('原请求未提交。可用原请求继续，资料变化时请重新试查。')
      }
      done(true,(withdraw?'已撤回':'已发布')+' · 提交版本 '+receipt.committed+'，'+
        (receipt.current?'当前生效第 '+receipt.current+' 版':'当前无生效版'))
    } catch(e) {
      if (!(e instanceof api.ApiError) || !e.code || e.code==='INTERNAL') {
        setPending(intent);enable(false)
        return fail('尚未收到完整回执，请先按原请求核对结果。')
      }
      window.sessionStorage.removeItem(pendingKey(employee.id))
      setPending(undefined)
      reset()
      throw e
    }
  }
  return <Modal title={withdraw?'确认撤回知识？':'核对与发布'} busy={busy} close={close}>
    <div className="publication">
      <strong>{title}</strong>
      <p className="caption">{employee.name} · {item.active?'当前生效第 '+item.active+' 版':'尚未发布'}</p>
      <Audience names={trial?.audience ?? audience} future={!withdraw}/>
      {withdraw && <>
        {item.current.length>1 && <p className="warning">将一次撤回这份文档的全部 {item.current.length} 段。</p>}
        <p>撤回后同事无法再引用这份资料。历史会话中依赖它的回复和来源将隐藏。未发布的草稿会保留。</p>
      </>}
      {!withdraw && draft && !pending && <>
        <label className="field">资料分类
          <select value={kind} onChange={e=>{choose(e.target.value as Classification);reset()}}>
            <option value="" disabled>选择可引用范围</option>
            <option value="ordinary">普通资料 · 发布后可按全文查询</option>
            <option value="restricted">限定资料 · 仅按核对过的关系查询</option>
          </select>
        </label>
        {draft.inherited && <p className="warning">本资料或相同正文曾受限，改为普通资料会开放全文。</p>}
        <ReviewSections key={kind} item={item} draft={draft} kind={kind} question={input}/>
        <label className="field">试查问题
          <input ref={input} value={question} maxLength={4000} onChange={e=>{ask(e.target.value);reset()}} placeholder="输入同事可能会问的问题"/>
        </label>
        <button className="secondary" disabled={busy || !kind || !question.trim()} onClick={()=>run(compare)}>发布前试查</button>
        {trial && <>
          <h3 ref={result} tabIndex={-1}>试查结果 · {trial.classification==='restricted'?'限定资料':'普通资料'}</h3>
          <button className="text-btn" onClick={()=>input.current?.focus()}>返回试查问题</button>
          <p className="caption">{trial.user} · {trial.date} · 只比对依据，不调用模型</p>
          <div className="publication-pair" aria-live="polite">
            <section><strong>现在可引用</strong><Evidence side={trial.current}/></section>
            <section><strong>发布后可引用</strong><Evidence side={trial.proposed}/></section>
          </div>
          {!!trial.expanded.length && <div className="publication-expanded">
            <strong>新增或变更的可引用原文</strong>
            {trial.expanded.map(n=>{
              const p=draft.parts[n-1]
              return <div key={n}><p className="caption">第 {n} 段 · {restricted?
                p.graph?.facts.map(f=>[f.scope || '未限定范围',...Object.values(f.policy ?? {})].join(' · ')).join('、'):'全文可查'}</p>
                <p className="prose">{p.content}</p></div>
            })}
            <label className="revision-check"><input type="checkbox" checked={allowed} onChange={e=>allow(e.target.checked)}/>我已核对这些原文和适用范围，确认允许引用</label>
          </div>}
          {item.active && <p className="warning">发布后旧版引用及依赖它的历史回答将隐藏。</p>}
        </>}
        {discard ? <p className="warning">放弃将删除本次草稿，不影响现行版。
          <button className="text-btn" onClick={()=>run(async()=>{await api.discard(employee.id,base);done(false,'已放弃草稿')})}>确认放弃</button></p>
          : <button className="text-btn remove" onClick={()=>confirmDiscard(true)}>放弃草稿</button>}
      </>}
      {error && <p role="alert" className="form-error">{error}</p>}
      <div className="modal-foot">
        <button className="secondary" onClick={close}>{withdraw?'取消':'暂不发布'}</button>
        {pending ? <button className="primary" onClick={()=>run(()=>submit(!retry))}>{retry?'按原请求继续':'核对发布结果'}</button>
          : <button className={withdraw?'danger':'primary'} disabled={busy || !withdraw && (!trial || !!trial.expanded.length && !allowed)}
            onClick={()=>run(()=>submit(false))}>{withdraw?'确认撤回':item.active?'发布新版':'发布资料'}</button>}
      </div>
    </div>
  </Modal>
}

const libraryViews = {all:'全部',draft:'待核草稿',current:'现行',pending:'待核旧料',history:'历史版本'}
type LibraryView = keyof typeof libraryViews

function inspectVersion(parts:Material['current'], keyword:string) {
  if (!parts.length) return
  const title=sourceTitle(parts[0])
  const titleHit=!!keyword && title.toLowerCase().includes(keyword)
  const hits:number[]=[]
  let offset=0
  if (keyword) parts.forEach((part,i)=>{
    const index=part.content.toLowerCase().indexOf(keyword)
    if (index<0) return
    if (!hits.length) offset=Math.max(0,index-20)
    hits.push(i+1)
  })
  const text=parts[(hits[0] ?? 1)-1].content
  const sample=(offset?'…':'')+text.slice(offset,offset+80)+(text.length>offset+80?'…':'')
  const facts=parts.reduce((sum,p)=>sum+(p.graph?.facts.length ?? 0),0)
  return {parts,title,titleHit,hits,facts,sample,matches:!keyword || titleHit || !!hits.length}
}

function LibraryVersion({data,label,number,future,audience}:{
  data:NonNullable<ReturnType<typeof inspectVersion>>;label:string;number:string;future:boolean;audience:string[]
}) {
  const {title,parts,titleHit,hits,facts,sample}=data
  return <section className="library-version">
    <details>
      <summary>
        <span className="library-label">{label}</span>
        <strong>{title}</strong>
        <span className="caption">{number}</span>
        <span className="caption">共 {parts.length} 段</span>
        {!!facts && <span className="graph-count">{facts} 条事实</span>}
        {!data.matches && <span className="caption">此版未命中</span>}
        <Glyph name="down" size={15}/>
        {(titleHit || !!hits.length) && <span className="library-hit">命中{[
          titleHit && '标题',hits.length>0 && '正文第 '+hits.join('、')+' 段',
        ].filter(Boolean).join('和')}</span>}
        <span className="library-sample">摘录 · {sample}</span>
      </summary>
      {!future && parts[0].revisedAt && <p className="caption">更新于 {new Date(parts[0].revisedAt).toLocaleString('zh-CN')}</p>}
      {parts.map((part,i)=><div key={part.id}>
        <h3 className="caption">第 {i+1} 段{hits.includes(i+1) && ' · 正文命中'}</h3>
        <p className="prose">{part.content}</p>
      </div>)}
    </details>
    <div className="caption"><Audience names={audience} future={future}/></div>
  </section>
}

function Sources({employee, mode, edit, editor, done, singleSaved, reload}: {
  reload: () => void
  singleSaved: () => void
  employee: Employee; mode: api.Session['mode']; edit: Props['edit']; editor?: Editor; done: (changed:boolean,message?:string)=>void
}) {
  const [query, search] = useState('')
  const [view,setView]=useState<LibraryView>('all')
  const [library,setLibrary]=useState<Library>()
  const [confirmed, confirm] = useState(false)
  useLayoutEffect(() => {
    if (editor?.singleResult === 'saved' && editor.owner === employee.id && library) {
      confirm(true)
      edit()
    } else if (editor) confirm(false)
  }, [editor, employee.id, library, edit])
  const [pending]=useState(()=>window.sessionStorage.getItem(pendingKey(employee.id)))
  const [checking,check]=useState(false)
  async function reconcile() {
    if (checking || !pending) return
    check(true)
    try {
      const intent:PublicationIntent=JSON.parse(pending)
      const receipt=await api.publication(employee.id,intent,true)
      window.sessionStorage.removeItem(pendingKey(employee.id))
      if (!receipt.committed) return done(false,'原请求未提交，请重新核对资料。')
      done(true,(intent.action==='withdraw'?'已撤回':'已发布')+' · 提交版本 '+receipt.committed+'，'+
        (receipt.current?'当前生效第 '+receipt.current+' 版':'当前无生效版'))
    } catch(e) {
      if (e instanceof SyntaxError || e instanceof api.ApiError &&
          ['NOT_FOUND','FORBIDDEN','REQUEST_CONFLICT','INVALID_INPUT'].includes(e.code)) {
        window.sessionStorage.removeItem(pendingKey(employee.id))
        return done(false,'授权或请求已变化，无法读取原回执。')
      }
      setError(e as Error)
    } finally {check(false)}
  }
  const [error,setError]=useState<Error>()
  const [attempt,retry]=useState(0)
  useEffect(()=>{
    let active=true
    setError(undefined)
    setLibrary(undefined)
    api.loadLibrary(employee.id).then(data=>{if(active) setLibrary(data)},e=>{
      if (!active) return
      if (e instanceof api.ApiError && ['NOT_FOUND','FORBIDDEN'].includes(e.code))
        window.sessionStorage.removeItem(pendingKey(employee.id))
      setError(e)
    })
    return ()=>{active=false}
  },[employee.id,attempt])
  useLayoutEffect(() => {
    if ((editor?.batchResult || editor?.singleResult) && error instanceof api.ApiError &&
      (error.status === 403 || error.status === 404)) edit()
  }, [error, editor, edit])
  if (error) return <Problem error={error} retry={()=>retry(attempt+1)}/>
  if (!library) return <Status>正在读取知识库…</Status>
  const {materials,audience}=library
  const items=materials.flatMap(r=>r.current)
  const keyword=query.trim().toLowerCase()
  const rows=materials.map(r=>{
    const draft=inspectVersion(r.draft?.parts ?? [],keyword)
    const current=inspectVersion(r.current,keyword)
    const archive=r.versions.filter(v=>!keyword || v.title.toLowerCase().includes(keyword))
    const matches={
      draft:!!draft?.matches,current:!!current?.matches,
      pending:archive.some(v=>v.pending),history:archive.some(v=>!v.pending),
    }
    return {r,draft,current,archive,matches:{...matches,all:Object.values(matches).some(Boolean)}}
  })
  const shown=rows.filter(row=>row.matches[view])
  const selected=editor?.owner===employee.id ? materials.find(r=>r.id===editor.sourceId) : undefined
  const parts=selected?.draft?.parts ?? selected?.current
  const open=(kind:Editor['kind'],sourceId:string)=>edit({owner:employee.id,sourceId,kind})
  const saved=()=>done(false,'草稿已保存，尚未发布')
  const prepare=async(r:Material,generation?:number)=>{
    const base=version(r)
    try {
      await api.saveDraft(employee.id,generation ? {kind:'restore',base,version:generation}
        : {kind:'classification',base,classification:r.restricted?'restricted':'ordinary'})
      saved()
    }
    catch(e) {setError(e as Error)}
  }
  return <>
    {confirmed && <p role="status" className="caption">草稿已保存，尚未发布</p>}
    {pending && <div><p role="status">上次操作尚未取得回执，请先核对结果。</p>
      <button className="primary" disabled={checking} onClick={reconcile}>核对发布结果</button></div>}
    {!!items.length && <GraphBrowser sources={items} annotate={id=>{
      const target=materials.find(r=>r.current.some(p=>p.id===id))
      if (target) open('graph',target.id)
    }}/>}
    {materials.length ? <>
      <div className="source-search">
        <input aria-label="搜索知识库" type="search" value={query} placeholder="搜标题或正文，旧料与历史仅搜标题"
          onChange={e=>search(e.target.value)}/>
        <span className="caption" role="status">{shown.length} 份资料</span>
      </div>
      <div className="library-views" role="group" aria-label="按资料状态筛选">
        {(Object.keys(libraryViews) as LibraryView[]).map(key=>
          <button key={key} aria-pressed={view===key} onClick={()=>setView(key)}>
            {libraryViews[key]} · {rows.filter(row=>row.matches[key]).length}
          </button>)}
      </div>
      {!shown.length && <div className="empty">{keyword?'未找到匹配的资料':'此状态下暂无资料'}
        <button className="text-btn" onClick={()=>{search('');setView('all')}}>查看全部资料</button>
      </div>}
    </> : <div className="empty">这位员工还没有可用知识。请添加知识或导入文档。</div>}
    {shown.map(({r,draft,current,archive})=>{
      const primary=draft ?? current
      const historical=view==='pending' || view==='history'
      const versions=historical ? archive.filter(v=>v.pending===(view==='pending')) : archive
      return <article key={r.id} className="entry library-entry" aria-label={primary?.title ?? versions[0].title}>
        {draft && <LibraryVersion data={draft} label="草稿待核对 · 尚未发布，不生效"
          number={'草稿修订号 '+r.revision} future audience={audience}/>}
        {current && <LibraryVersion data={current} label={'当前生效 · '+(r.restricted?'限定资料':'普通资料')}
          number={'第 '+r.active+' 版'} future={false} audience={audience}/>}
        {primary && <div className="entry-tools">
          {draft && current && <span className="caption">编辑、标注与发布针对草稿，撤回针对现行版</span>}
          {draft && <button className="primary" disabled={!!pending} onClick={()=>open('review',r.id)}>核对与发布</button>}
          <button className="text-btn graph-action" onClick={()=>open('graph',r.id)}>
            <Glyph name="flow" size={15}/>{primary.facts?'管理标注':'标注事实'}</button>
          <button className="text-btn" onClick={()=>open('revision',r.id)}>{draft?'编辑草稿':'更新版本'}</button>
          {current && !draft && <button className="text-btn" onClick={()=>prepare(r)}>调整分类</button>}
          {current && <button className="text-btn remove" disabled={!!pending} onClick={()=>open('withdraw',r.id)}>
            <Glyph name="remove" size={15}/>{r.current.length>1?'撤回整份':'撤回'}</button>}
        </div>}
        {!!versions.length && <details className="library-archive" key={view+':'+keyword}
          open={historical || !!keyword || !primary}>
          <summary><Glyph name="down" size={15}/>{primary?'待核旧料与历史版本':versions[0].title} · {versions.length} 版 · 不供咨询</summary>
          <p className="caption">仅有标题和版号。{draft?'请先处理现有草稿。':'恢复为草稿后可核对原文，发布前不生效。'}</p>
          {versions.map(v=><p key={v.generation}>{v.pending?'待核旧料':'历史'} · {v.title} · 第 {v.generation} 版
            {keyword && <span className="library-hit">命中标题</span>}
            {!draft && <button className="text-btn" onClick={()=>prepare(r,v.generation)}>恢复为草稿</button>}</p>)}
        </details>}
      </article>
    })}
    {selected && parts && editor?.kind==='graph' && <GraphEditor key={selected.id} employee={employee} parts={parts}
      sources={items} current={selected.current} base={version(selected)} mode={mode} close={()=>edit()} done={saved}/>}
    {editor?.owner === employee.id && editor.singleResult !== 'saved' &&
      (editor.kind === 'import' || editor.kind === 'revision' && (selected && parts || editor.singleResult)) &&
      <ImportDocument singleResult={editor.singleResult}
        recordSingle={singleResult => edit({...editor, singleResult})}
        denied={() => {
          edit()
          setLibrary(undefined)
          setError(new Error('无法访问知识库，请重新核对权限。如已提交，请先核对原员工草稿，勿重复保存。'))
        }}
        reload={reload} result={editor.batchResult} remember={batchResult =>
        edit({kind: 'import', owner: employee.id, batchResult})} employee={employee} replace={parts} base={selected && version(selected)}
        titles={rows.flatMap(({draft,current})=>[draft,current].flatMap(v=>v?[v.title]:[]))} close={()=>edit()} done={editor.batchResult ? saved : singleSaved}/>}
    {selected && (editor?.kind==='review' && selected.draft || editor?.kind==='withdraw' && selected.active!==null) &&
      <Review item={selected} employee={employee} audience={audience} withdraw={editor.kind==='withdraw'}
        close={()=>done(false)} done={done}/>}
  </>
}

function Sharing({employee, editor, edit}: {employee: Employee; editor: Editor; edit: Props['edit']}) {
  const receipt = editor.sharing
  const close = () => edit()
  const [people, setPeople] = useState<api.Person[]>()
  const [selection, select] = useState('')
  const [phase, setPhase] = useState<'reading' | 'ready' | 'saving' | 'reconcile' | 'failed' | 'denied'>(
    receipt ? 'reconcile' : 'reading')
  const cancel = useRef<() => void>(undefined)
  const picker = useRef<HTMLSelectElement>(null)
  const retry = useRef<HTMLButtonElement>(null)
  const label = (item: Pick<api.Person, 'name' | 'userId'>) => item.name + ' · ' + item.userId

  // A local deadline ends the wait, not the server operation.
  function wait<T>(request: Promise<T>, accept: (result: T) => boolean, operation: 'read' | 'write') {
    let active = true
    const timer = setTimeout(() => finish(), 10_000)
    function stop() {
      active = false
      clearTimeout(timer)
    }
    cancel.current = stop
    function finish(result?: T, error?: unknown) {
      if (!active) return
      stop()
      select('')
      if (result !== undefined && accept(result)) {
        setPhase('ready')
        return
      }
      setPeople(undefined)
      if (error instanceof api.ApiError && [401, 403, 404].includes(error.status ?? 0)) {
        edit({...editor, sharing: undefined})
        setPhase('denied')
      } else {
        setPhase(operation === 'read' ? 'failed' : 'reconcile')
      }
    }
    request.then(value => finish(value), error => finish(undefined, error))
  }

  function read() {
    setPhase('reading')
    wait(api.listPeople(employee.id), ({people}) => {
      const ids = new Set<string>()
      if (!Array.isArray(people)) return false
      for (const item of people) {
        if (!item || typeof item.userId !== 'string' || !/^[a-z0-9_-]{1,48}$/.test(item.userId) ||
            ids.has(item.userId) || typeof item.name !== 'string' || !item.name.trim() ||
            item.name.length > 64 || /[\x00-\x1f]/.test(item.name) || typeof item.shared !== 'boolean') return false
        ids.add(item.userId)
      }
      setPeople(people)
      if (receipt?.confirmed) edit({...editor, sharing: undefined})
      return true
    }, 'read')
  }
  useLayoutEffect(() => {
    // Reauthorization remounts this dialog. Only an explicit read may reconcile a prior write.
    if (!receipt) read()
    return () => cancel.current?.()
  }, [])
  useLayoutEffect(() => {
    if (phase === 'ready') picker.current?.focus()
    else retry.current?.focus()
  }, [phase])

  const person = people?.find(item => item.userId === selection)
  const current = people?.find(item => item.userId === receipt?.userId)
  function apply() {
    if (!person || phase !== 'ready') return
    setPhase('saving')
    const shared = !person.shared
    const action = {name: person.name, userId: person.userId, grant: shared, confirmed: false}
    edit({...editor, sharing: action})
    wait(api.setSharing(employee.id, person.userId, shared), result => {
      if (result.ok !== true || Object.keys(result).length !== 1) return false
      setPeople(people?.map(item => item === person ? {...item, shared} : item))
      edit({...editor, sharing: {...action, confirmed: true}})
      return true
    }, 'write')
  }
  return <Modal title="授权咨询" close={close} busy={phase === 'saving'}>
    <strong>{employee.name}</strong>
    <p className="muted">同组织成员可向这位数字员工提问并查看回复引用的知识。成员不能修改配置，彼此的私聊不会共享。</p>
    <p className="warning">撤回后，成员无法再查看原有会话。重新授权也不会恢复历史。</p>
    <div className="sharing">
      {receipt && phase !== 'saving' && <div className="share-result" role="status">
        {receipt.confirmed ? <p>{label(receipt)}{receipt.grant ? ' 已获咨询权限' : ' 的咨询权限已撤回'}</p> :
          <p>{label(receipt)} 的{receipt.grant ? '授予' : '撤回'}结果未确认。{people
            ? '当前状态不能证明上次操作是否成功。' : '请重新读取授权状态，系统不会自动重发。'}</p>}
        {people && !receipt.confirmed && <p>{current ? label(current) + (current.shared ? ' 当前已授权' : ' 当前未授权')
          : '原账号不在名单中，无法核对。请联系管理员。'}</p>}
      </div>}
      {phase === 'reading' && <Status>正在读取组织成员…</Status>}
      {phase === 'failed' && <p role="alert">未能确认成员名单，请重新读取授权状态。</p>}
      {phase === 'denied' && <p role="alert">成员或员工不可用，或已失去管理权限。请关闭后检查权限和名单。</p>}
      {people && (!people.length ? <p className="empty">组织内暂无其他成员。</p>
        : <>
          <label className="field">组织成员
            <select ref={picker} value={selection} onChange={event => {
              select(event.target.value)
              if (receipt?.confirmed) edit({...editor, sharing: undefined})
            }}>
              <option value="">请选择组织成员</option>
              {people.map(item => <option value={item.userId} key={item.userId}>
                {label(item)}{item.shared ? ' · 已授权' : ''}
              </option>)}
            </select>
          </label>
          <div className="share-result" role="status">{person && (person.shared ? '该成员已获咨询权限' : '该成员尚未获授权')}</div>
        </>)}
      <div className="modal-foot">
        <button className="secondary" onClick={close}>完成</button>
        {(phase === 'failed' || phase === 'reconcile') && <button className="primary" ref={retry} onClick={read}>重新读取授权状态</button>}
        {person && <button className={person.shared ? 'danger' : 'primary'} onClick={apply}>
          {phase === 'saving' ? '正在更新…' : person.shared ? '撤回咨询权限' : '授予咨询权限'}
        </button>}
      </div>
    </div>
  </Modal>
}

const profileFields = [
  ['title', '员工名称'], ['content', '角色指令'], ['modelId', '对话模型'],
  ['welcome', '开场白'], ['starters', '快捷问题'],
] as const

function ProfileReview({value, owner, edit, session}: {
  value: Editor; owner: Employee; edit: Props['edit']; session: api.Session
}) {
  const latest = employeeEditor(session, owner)
  const initial = employeeEditor(session, value.base)
  const [choices, choose] = useState<Record<string, 'mine' | 'latest'>>({})
  const next = {...latest, reviewed: true}
  let undecided = false
  function display(input: Editor, field: typeof profileFields[number][0]) {
    if (field === 'modelId') {
      const model = session.models?.find(item => item.id === (input.modelId ?? session.defaultModelId))
      if (input.modelId) return model?.name ?? '原模型已不可用'
      return model ? '跟随组织默认 · ' + model.name : '组织默认模型不可用'
    }
    if (field === 'starters') return input.starters?.map(text => text.trim()).filter(Boolean).join('\n') || '（空）'
    return input[field] || '（空）'
  }
  const rows = profileFields.map(([field, label]) => {
    const local = JSON.stringify(value[field])
    const remote = JSON.stringify(latest[field])
    const original = JSON.stringify(initial[field])
    if (local === remote && original === remote) return null
    const selected = choices[field] ?? (local === original || local === remote ? 'latest' : remote === original ? 'mine' : undefined)
    if (!selected) undecided = true
    const fixed = field === 'modelId' && !value.modelId && !!owner.modelId
    if (selected === 'mine') Object.assign(next, {[field]: value[field]})
    return <fieldset key={field}>
      <legend>{label}{!selected && ' · 两边都改过，请选择'}</legend>
      <div className="profile-options">
        {(['latest', 'mine'] as const).map(side => <label key={side}>
          <input type="radio" name={field} aria-label={label + (side === 'mine' ? '用我的输入' : '用最新版')}
            disabled={fixed && side === 'mine'} checked={selected === side} onChange={() => choose({...choices, [field]: side})}/>
          {side === 'mine' ? '我的输入' : '最新版'}
          <span tabIndex={0}>{display(side === 'mine' ? value : latest, field)}</span>
        </label>)}
      </div>
    </fieldset>
  })
  return <Modal title="员工资料已更新" busy={false} close={() => edit()}>
    <div className="profile-review">
      <p className="muted">已保留你的输入。核对变化，选择要保留的内容，继续编辑后再保存。</p>
      {rows}
      <div className="modal-foot">
        <button className="secondary" onClick={() => edit()}>放弃我的输入</button>
        <button className="primary" disabled={undecided} onClick={() => edit(next)}>按选择继续编辑</button>
      </div>
    </div>
  </Modal>
}

function EditForm({value, edit, saved, owner, session, refresh}: {
  value: Editor; owner?: Employee; session: api.Session; refresh: () => void
} & Pick<Props, 'edit' | 'saved'>) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [rejected, setRejected] = useState<string[]>([])
  const active = useRef(false)
  useLayoutEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])
  const employee = value.kind === 'employee'
  const chooseModel = employee && (session.models !== undefined || !!value.modelId)
  const models = (session.models ?? []).filter(item => !rejected.includes(item.id))
  // 旧员工未绑定时仅展示本次目录中的默认值。保存其他字段不得将其固化。
  const follow = owner && !owner.modelId ? models.find(item => item.id === session.defaultModelId) : undefined
  const selected = value.modelId ? models.find(item => item.id === value.modelId) : follow
  const missing = chooseModel && !selected
  const changed = owner && selected && selected.id !== (owner.modelId ?? session.defaultModelId)
  const hint = !models.length ? '暂无可用模型，请联系管理员配置后刷新页面。'
    : missing && value.modelId ? '该模型已不可用，请重新选择。'
    : missing && owner ? '组织默认模型不可用，请选择模型或联系管理员。'
    : changed ? '保存模型设置后，历史对话仍可查看。继续提问需要新建对话。' : ''
  const title = employee ? (owner ? '编辑数字员工' : '创建数字员工') : '添加知识'
  const action = employee ? (owner ? value.reviewed ? '确认保存' : '保存' : '创建') : '保存草稿'

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy || missing) return
    const title = value.title?.trim() ?? ''
    const content = value.content?.trim() ?? ''
    if (!title || !content) return setError('请填写所有必填项，内容不能全为空格')
    const welcome = value.welcome?.trim() ?? ''
    const starters = value.starters?.map(text => text.trim()).filter(Boolean) ?? []
    if (new Set(starters).size !== starters.length) return setError('快捷问题有重复，请保留一条。')
    setBusy(true)
    setError('')
    if (value.profileConflict) edit({...value, profileConflict: false})
    try {
      if (employee) {
        const result = await api.saveEmployee({
          name: title, instructions: content, modelId: value.modelId, profileVersion: value.base?.profileVersion,
          ...(welcome !== (value.base?.welcome ?? '') && {welcome}),
          ...(JSON.stringify(starters) !== JSON.stringify(value.base?.starters ?? []) && {starters}),
        }, owner?.id)
        if (!active.current) return
        saved(result)
      } else if (owner) {
        await api.addSource(owner.id, {title, content})
        refresh()
      }
      edit()
    } catch (error) {
      if (!active.current) return
      if (employee && owner && error instanceof api.ApiError) {
        if (error.status === 403 || error.status === 404) {
          edit()
          refresh()
          return
        }
        if (error.code === 'PROFILE_CHANGED') {
          // PATCH 已结束。重读期间由工作区锁屏，不能依赖表单卸载来解除忙碌。
          setBusy(false)
          edit({...value, profileConflict: true})
          refresh()
          return
        }
      }
      if (employee && selected && error instanceof api.ApiError && error.code === 'MODEL_UNAVAILABLE') {
        setRejected(prior => [...prior, selected.id])
      } else setError(reason(error))
      setBusy(false)
    }
  }
  return <Modal title={title} busy={busy} close={() => edit()}>
    <form onSubmit={submit}>
      {value.profileConflict && <p className="warning" role="status">
        员工资料已恢复到编辑前的版本。你的输入已保留，尚未保存。请核对后再次保存或取消。
      </p>}
      {!employee && <p className="muted">保存到 {owner?.name}，发布前同事不可引用</p>}
      <label className="field">{employee ? '员工名称' : '知识标题'}
        <input required maxLength={employee ? 64 : 120} value={value.title ?? ''}
          onChange={event => edit({...value, title: event.target.value})}/>
      </label>
      {chooseModel && <>
        <label className="field">对话模型
          <select required value={selected ? value.modelId ?? '@default' : ''} disabled={!models.length}
            aria-describedby={hint ? 'model-hint' : undefined}
            onChange={event => { edit({...value, modelId: event.target.value === '@default' ? undefined : event.target.value}); setError('') }}>
            <option value="" disabled>请选择对话模型</option>
            {follow && <option value="@default">跟随组织默认 · {follow.name}</option>}
            {models.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
        {hint && <p id="model-hint" className="warning" role={missing ? 'alert' : 'status'}>{hint}</p>}
      </>}
      <label className="field">{employee ? '角色指令' : '知识内容'}
        <textarea required rows={employee ? 5 : 9} maxLength={employee ? 4000 : 12000} value={value.content ?? ''}
          placeholder={employee ? '说明这位员工的职责、回答范围和沟通方式' : '输入可供引用的知识内容'}
          onChange={event => edit({...value, content: event.target.value})}/>
      </label>
      {employee && <details className="welcome-editor">
        <summary><Glyph name="discuss"/>开场白与快捷问题<Glyph name="down" size={16}/></summary>
        <p className="muted">有咨询权限的同事会在新对话中看到这些内容。留空可恢复默认显示。</p>
        <label className="field">开场白
          <textarea rows={3} maxLength={500} placeholder="说明可以帮同事解决什么问题" value={value.welcome ?? ''}
            onChange={event => edit({...value, welcome: event.target.value})}/>
        </label>
        <div className="field">快捷问题
          {[0, 1, 2, 3].map(index => <input key={index} maxLength={80} aria-label={'快捷问题 ' + (index + 1)}
            placeholder={'问题 ' + (index + 1)} value={value.starters?.[index] ?? ''}
            onChange={event => {
              const starters = Array.from({length: 4}, (_, i) => i === index ? event.target.value : value.starters?.[i] ?? '')
              edit({...value, starters})
              setError('')
            }}/>)}
        </div>
      </details>}
      {error && <div role="alert" className="form-error">{error}</div>}
      <div className="modal-foot">
        <button type="button" className="secondary" onClick={() => edit()}>取消</button>
        <button type="submit" disabled={missing} className="primary">{busy ? '处理中…' : action}</button>
      </div>
    </form>
  </Modal>
}

export function Admin(props: Props) {
  const {data, open, start, employeeId, editor, edit} = props
  const managed = data.employees.filter(item => item.access !== 'member')
  const owner = managed.find(item => item.id === editor?.owner)
  const employee = managed.find(item => item.id === employeeId) ?? managed[0]
  useLayoutEffect(() => {
    if (editor?.kind !== 'import' && editor?.kind !== 'revision') return
    if (props.page !== 'knowledge' || !owner || owner !== employee) edit()
    // Pin an implicit first selection before a roster refresh can reorder it.
    else if (employeeId !== owner.id) open('knowledge', owner.id)
  }, [editor, props.page, owner, employee, employeeId, edit, open])
  const receiptKey='sispace:publication:notice:'+employee?.id
  const [notice,notify]=useState(()=>window.sessionStorage.getItem(receiptKey) ?? '')
  useEffect(()=>{
    notify(window.sessionStorage.getItem(receiptKey) ?? '')
    window.sessionStorage.removeItem(receiptKey)
  },[receiptKey])
  useLayoutEffect(() => {
    if ((editor?.kind === 'import' || editor?.kind === 'revision') && notice === '草稿已保存，尚未发布') notify('')
  }, [editor, notice])
  const [revision, refresh] = useState(0)
  function reloadKnowledge() {
    // 写入会改变团队授权版本。现在就同步，避免下一次轮询中途关闭刚打开的标注表单。
    refresh(prior => prior + 1)
    if (api.isTeam(data.session)) props.refresh()
  }
  return <section className="admin">
    <div className="admin-inner">
      {props.page === 'collaboration' && api.isTeam(data.session) ? <CollaborationPage data={data} refresh={props.refresh} start={start}/>
        : props.page === 'workflows' && api.isTeam(data.session) ? <WorkflowsPage data={data} refresh={props.refresh}/>
        : props.page === 'schedules' && api.isTeam(data.session) ? <SchedulesPage data={data} trialFeedback={props.trialFeedback} refresh={props.refresh} openThread={props.openThread}/>
        : props.page === 'models' && data.session.modelAdmin ? <ModelManager syncModels={props.syncModels} {...props.modelFeedback}/>
        : props.page !== 'knowledge' ? <Profiles {...props}/> : !employee
        ? <div className="empty">你只能管理自己创建的数字员工的知识库。
          <button className="secondary" onClick={() => open('employees')}>前往我的数字员工</button>
        </div> : <>
          <div className="section-head">
            <h1>员工知识库</h1>
            <div className="knowledge-actions">
              <button className="secondary" onClick={() => edit({kind: 'import', owner: employee.id})}>
                <Glyph name="note" size={17}/>导入文档
              </button>
              <button className="primary" onClick={() => edit({kind: 'source', owner: employee.id})}>
                <Glyph name="add" size={17}/>添加知识
              </button>
            </div>
          </div>
          <div className="knowledge-head">
            <select aria-label="选择数字员工" value={employee.id} onChange={event => open('knowledge', event.target.value)}>
              {managed.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
            <button className="text-btn" onClick={() => start(employee.id)}><Glyph name="chat" size={16}/>发起对话</button>
          </div>
          {notice && <p role="status" className="caption">{notice}</p>}
          <div className="entries"><Sources key={employee.id + ':' + revision} employee={employee} mode={data.session.mode} edit={edit}
            editor={editor} reload={() => { edit(); reloadKnowledge() }} singleSaved={() => {
              edit({kind: 'import', owner: employee.id, singleResult: 'saved'})
              reloadKnowledge()
            }} done={(replaced,message) => {
              if (message && api.isTeam(data.session)) window.sessionStorage.setItem(receiptKey,message)
              notify(message ?? '')
              edit()
              if (replaced) props.withdrawn()
              reloadKnowledge()
            }}/></div>
        </>}
    </div>
    {editor && editor.kind !== 'withdraw' && editor.kind !== 'review' && editor.kind !== 'import' && editor.kind !== 'revision' && editor.kind !== 'graph' && (!editor.owner || owner) && (editor.kind === 'sharing'
      ? owner && <Sharing key={owner.id} employee={owner} editor={editor} edit={edit}/>
      : editor.kind === 'employee' && owner && editor.base?.profileVersion !== owner.profileVersion
      ? <ProfileReview key={owner.profileVersion} value={editor} owner={owner} edit={edit} session={data.session}/>
      : <EditForm key={editor.owner ?? 'create'} value={editor} owner={owner} session={data.session} edit={edit} saved={props.saved}
        refresh={editor.kind === 'employee' ? props.refresh : reloadKnowledge}/>)}
  </section>
}
