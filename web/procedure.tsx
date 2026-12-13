import {useEffect, useRef, useState} from 'react'
import {changes, checkPath, compareTrial, coverage, display, edges, encodeSpec, examples, guidedTrial, inspect, operations, parseSpec, reviewOpinions, symbols, type Field, type Spec, type Step, type Trace} from '../workflows/procedure.ts'
import {ApiError, request} from './api.ts'
import {Modal} from './ui.tsx'

type Draft = {id:string;revision:number;spec:Spec}
type Entry = Omit<Draft,'spec'> & {title:string}
type Result = Trace & {revision:number;sample:number;id:string}
const blank:Spec = {title:'',format:1,basis:[],text:{t:''},start:'',nodes:{},fields:{},input:{},cases:[[{},null,'']]}
const types = {date:'日期',minutes:'分钟',bool:'是或否',text:'短文本'}
const source = {snapshot:'合成快照',input:'模拟输入'}
const truth = {true:'是',false:'否'}
function free(prefix:string, table:object) {
  let i=1
  while (Object.hasOwn(table,prefix+i)) i++
  return prefix+i
}

function choice(label:string, value:string, options:Record<string,string>, update:(v:string)=>void, optional=false) {
  return <label className="field">{label}<select value={value} onChange={e=>update(e.target.value)}>
    {(optional || !Object.hasOwn(options,value)) && <option value="">请选择</option>}
    {Object.entries(options).map(([id,name])=><option key={id} value={id}>{name}</option>)}
  </select></label>
}

function Builder({spec:s,edit,active,select}:{spec:Spec;edit:(fn:(d:Spec)=>void)=>void;active:string;select:(id:string)=>void}) {
  const n = s.nodes[active]
  const names = Object.fromEntries(Object.entries(s.nodes).map(([k,v])=>[k,k+' · '+operations[v[1]]+' '+(v[1]==='end'?v[2].slice(0,22):'')]))
  const fields = (kind:string) => Object.fromEntries(Object.entries(s.fields).filter(([,f])=>f[1]===kind).map(([k,f])=>[k,f[0]]))
  const products = Object.fromEntries(Object.entries(s.nodes).flatMap(([k,v])=>v[1]==='days'||v[1]==='sub' ? [[v[4],k+' 的结果 · '+(v[1]==='days'?'天':'分钟')]] : []))
  function step(fn:(v:Step)=>void) {edit(d=>fn(d.nodes[active]))}
  function make(op:Step[1],p:string,id:string):Step {
    switch(op) {
      case 'end': return [p,op,'']
      case 'review': return [p,op,[''],'','']
      case 'test': return [p,op,'','eq',0,'','']
      default: return [p,op,'','','result'+id,'']
    }
  }
  const target = (label:string,i:3|4|5|6) => choice(label,String(n[i]),names,v=>step(row=>{row[i]=v}),true)
  return <>
    <h3>工作说明</h3>
    {Object.entries(s.text).map(([k,p])=><div key={k}>
      <label className="field">段落 {k}<textarea rows={3} maxLength={16000} value={p} onChange={e=>edit(d=>{d.text[k]=e.target.value})}/></label>
      <div className="wf-row"><button className="secondary" disabled={Object.keys(names).length>=64} onClick={()=>{
        const id=free('S',names)
        edit(d=>{d.nodes[id]=make('end',k,id); if(!d.start)d.start=id}); select(id)
      }}>从此段添加步骤</button>
      <button className="text-btn" onClick={()=>edit(d=>{delete d.text[k]})}>删除段落 {k}</button></div>
    </div>)}
    <button className="secondary" disabled={Object.keys(s.text).length>=32} onClick={()=>edit(d=>{d.text[free('t',d.text)]=''})}>添加段落</button>
    <h3>输入字段</h3>
    {Object.entries(s.fields).map(([k,f])=><div key={k} className="sop-grid">
      <label className="field">字段名称<input maxLength={60} value={f[0]} onChange={e=>edit(d=>{d.fields[k][0]=e.target.value})}/></label>
      {choice('类型',f[1],types,v=>edit(d=>{
        d.fields[k][1]=v as Field[1]; delete d.input[k]; for(const c of d.cases) delete c[0][k]
      }))}
      {choice('来源',f[2],source,v=>edit(d=>{d.fields[k][2]=v as Field[2]}))}
      <button className="text-btn" onClick={()=>edit(d=>{
        delete d.fields[k]; delete d.input[k]; for(const c of d.cases) delete c[0][k]
      })}>移除字段 {f[0]}</button>
    </div>)}
    <button className="secondary" disabled={Object.keys(s.fields).length>=32} onClick={()=>edit(d=>{d.fields[free('f',d.fields)]=['','minutes','input']})}>添加字段</button>
    <div className="sop-start">{choice('起点',s.start,names,v=>edit(d=>{d.start=v}),true)}</div>
    <div className="sop-links">{Object.entries(names).map(([k,name])=><button key={k} className={active===k?'primary':'secondary'}
      aria-pressed={active===k} onClick={()=>select(k)}>{name}</button>)}</div>
    {n && <section key={active} className="sop-step">
      <h3>步骤 {active}</h3>
      {choice('关联段落',n[0],Object.fromEntries(Object.entries(s.text).map(([k,p])=>[k,k+' · '+p.slice(0,30)])),v=>step(row=>{row[0]=v}))}
      <p className="sop-quote">{s.text[n[0]]}</p>
      {choice('步骤操作',n[1],operations,v=>edit(d=>{d.nodes[active]=make(v as Step[1],n[0],active)}))}
      {n[1]==='end' && <label className="field">结束结果<textarea value={n[2]} maxLength={400} onChange={e=>step(row=>{row[2]=e.target.value})}/></label>}
      {(n[1]==='days'||n[1]==='sub') && <>
        {choice('被减数',n[2],fields(n[1]==='days'?'date':'minutes'),v=>step(row=>{row[2]=v}))}
        {choice('减去',n[3],fields(n[1]==='days'?'date':'minutes'),v=>step(row=>{row[3]=v}))}
        {target('下一步',5)}</>}
      {n[1]==='review' && <>
        <label className="field">复核项 · 每行一项<textarea value={n[2].join('\n')} onChange={e=>step(row=>{row[2]=e.target.value.split('\n')})}/></label>
        {target('通过去向',3)}{target('退回去向',4)}</>}
      {n[1]==='test' && <>
        {choice('判断字段',n[2],{...fields('minutes'),...fields('bool'),...products},v=>step(row=>{
          row[2]=v;row[3]='eq';row[4]=s.fields[v]?.[1]==='bool'?true:0
        }))}
        {typeof n[4]==='boolean' ? choice('等于',String(n[4]),truth,v=>step(row=>{row[4]=v==='true'})) : <>
          {choice('比较方式',n[3],symbols,v=>step(row=>{row[3]=v}))}
          <label className="field">判断值<input type="number" value={Number.isNaN(n[4])?'':n[4]} onChange={e=>step(row=>{row[4]=e.target.valueAsNumber})}/></label></>}
        {target('成立去向',5)}{target('不成立去向',6)}</>}
      <button className="text-btn" onClick={()=>{edit(d=>{delete d.nodes[active];if(d.start===active)d.start=''});select('')}}>删除步骤 {active}</button>
    </section>}
  </>
}

type Locate = (id:string,link?:boolean)=>void

function PathResult({expected,path,check,select}:{expected:string;path:string[];check:ReturnType<typeof checkPath>;select:Locate}) {
  return <div className="sop-path">
    <strong>{check.status==='一致'?'符合原预期':check.status==='不同'?'与原预期不同':'未设预期'}</strong>
    {check.status==='不同' && <>
      <div>原预期 · {expected.trim().split(/ +/).join(' → ')}</div>
      <div>首个偏离 · 第 {check.position} 项，预期 {check.expected??'停止'}，实际 {check.actual??'停止'}</div>
      <button className="text-btn" onClick={()=>select(check.at??'',true)}>{check.at?'检查步骤 '+check.at:'检查起点'}</button>
    </>}
    <div>实际 · <span>{path.join(' → ')}</span></div>
  </div>
}

function Expectation({spec,index,apply}:{spec:Spec;index:number;apply:(value:string)=>void}) {
  const [parts,setParts]=useState<string[][]>([])
  const preview=useRef<HTMLDivElement>(null)
  useEffect(()=>{preview.current?.focus()},[parts])
  const original=spec.cases[index][2]
  const path=parts.flat()
  const id=path.at(-1)
  const node=id && spec.nodes[id]
  const done=parts.at(-1)?.length===0 || !node || node[1]==='end'
  const options:{label:string;tokens:string[]}[]=[]
  if(node && !done) {
    const labels=node[1]==='review'?['通过','退回']:node[1]==='test'?['成立','不成立']:['继续']
    edges(node).forEach((next,i)=>{
      const target=spec.nodes[next]
      options.push({label:labels[i]+' → '+next+' · '+(target[1]==='end'?target[2]:operations[target[1]]),tokens:[next]})
    })
    if(node[1]==='review') options.push({label:'停在此处等待复核',tokens:[]})
    const keys=node[1]==='days'||node[1]==='sub'?[node[2],node[3]]:node[1]==='test'&&spec.fields[node[2]]?[node[2]]:[]
    const missing=(fields:string[])=>options.push({label:'缺少'+fields.map(k=>spec.fields[k][0]+'（'+k+'）').join('、'),tokens:fields.map(k=>'?'+k)})
    for(const key of new Set(keys)) missing(keys.filter(k=>k===key))
    if(new Set(keys).size===2) missing(keys)
  }
  return <section className="sop-expect">
    <strong>用例 {index+1} · {original.trim()?'原预期 '+original.trim().split(/ +/).join(' → '):'未设预期'}</strong>
    {!parts.length ? <button className="secondary" disabled={!!inspect(spec).length} onClick={()=>setParts([[spec.start]])}>
      {original.trim()?'修订预期路径':'设置预期路径'}</button> : <>
      <div role="status" ref={preview} tabIndex={-1}>拟设路径 · {path.join(' → ')}{parts.at(-1)?.length===0?'（待复核）':''}</div>
      {node && <span>步骤 {id} · {node[1]==='test'
        ? (spec.fields[node[2]]?.[0]??node[2])+' '+symbols[node[3]]+' '+display(node[4])
        : node[1]==='end'?node[2]:operations[node[1]]}</span>}
      <small>{done?'确认后只更新本用例，保存草稿后生效。':'请选择预期去向。切换用例或编辑草稿会取消本次设置。'}</small>
      {options.map(({label,tokens},i)=><button className="secondary" key={i} onClick={()=>setParts([...parts,tokens])}>{label}</button>)}
      <div className="sop-links">
        {parts.length>1 && <button className="text-btn" onClick={()=>setParts(parts.slice(0,-1))}>上一步</button>}
        <button className="text-btn" onClick={()=>setParts([])}>取消设置</button>
        {done && <button className="primary" disabled={original===path.join(' ')} onClick={()=>apply(path.join(' '))}>确认用例 {index+1} 的预期</button>}
      </div>
    </>}
  </section>
}

function Coverage({spec,blocked,select,choose}:{spec:Spec;blocked:boolean;select:Locate;choose:(i:number)=>void}) {
  const [report,show]=useState<ReturnType<typeof coverage>>()
  const [error,fail]=useState('')
  function run() {
    try {show(coverage(spec));fail('')}
    catch(e){show(undefined);fail((e as Error).message)}
  }
  function adjust(index:number) {
    choose(index)
    const field=document.querySelector<HTMLElement>('.sop-sample select')
    field?.focus()
    field?.scrollIntoView?.({block:'center'})
  }
  const gaps=report?.targets.filter(t=>!t.hits.length)??[]
  const hits=report?.targets.filter(t=>t.hits.length)??[]
  const runs=report?.runs??[]
  const differences=runs.filter(r=>r.check.status==='不同')
  const unset=runs.filter(r=>r.check.status==='未设预期')
  function row({index,id,path,stop,check,state,sharedExits}:typeof runs[number]) {
    return <div className="sop-change" key={index}>
      <button className="text-btn" onClick={()=>adjust(index)}>调整用例 {index+1}</button>
      <button className="text-btn" onClick={()=>select(id)}>定位步骤 {id}</button>
      <PathResult expected={spec.cases[index][2]} path={path} check={check} select={select}/>
      {sharedExits.length>0 && <div>
        两个出口通往同一步，路径一致时仍需核对实际出口。
        {sharedExits.map(exit=><div key={exit.id}>
          <button className="text-btn" onClick={()=>select(exit.id)}>定位步骤 {exit.id} · 实际{exit.label}</button>
        </div>)}
      </div>}
      {state} · {stop}
    </div>
  }
  return <section className="sop-coverage">
    <button className="secondary" disabled={blocked||!spec.cases.length} onClick={run}>核对全部用例（{spec.cases.length}）</button>
    {!spec.cases.length && <p>请先添加合成用例。</p>}
    {error && <p role="alert">{error}</p>}
    {report && <>
      <h3 role="status">编辑稿 · 已覆盖 {hits.length} / {report.targets.length} 个出口和结束步骤</h3>
      <div role="status">路径核对 · 一致 {runs.length-differences.length-unset.length} · 不同 {differences.length} · 未设预期 {unset.length}</div>
      <p className="muted">只核对路径。路径一致不代表业务含义相同，也不代表可以发布。</p>
      {differences.map(row)}
      {unset.map(row)}
      {gaps.length>0 && <><p>以下去向本次未走到，不能据此判断不可达。</p>
        {gaps.map(({id,label})=><button key={id+label} className="text-btn" onClick={()=>select(id)}>定位 {id} · {label}</button>)}</>}
      <details><summary>查看已覆盖项和对应的用例（{hits.length}）</summary>
        {hits.map(({id,label,hits})=><button key={id+label} className="text-btn" onClick={()=>select(id)}>{id} · {label} · 用例 {hits.join('、')}</button>)}
      </details>
      {runs.some(r=>r.check.status==='一致') && <h4>路径一致的用例</h4>}
      {['缺输入','待复核','已结束'].map(state=>{
        const group=report.runs.filter(r=>r.state===state && r.check.status==='一致')
        return group.length>0 && <details key={state} open={state!=='已结束'||group.some(r=>r.sharedExits.length>0)}>
          <summary>{state}（{group.length}）</summary>
          {group.map(row)}
        </details>
      })}
    </>}
  </section>
}

type Point = ReturnType<typeof guidedTrial>

function GuidedTrial({spec,index}:{spec:Spec;index:number}) {
  const [history,setHistory]=useState<Point[]>([])
  const [answers,setAnswers]=useState<Record<string,string>>({})
  const [error,fail]=useState('')
  const point=history.at(-1)
  const latest=point?.steps.at(-1)
  const heading=useRef<HTMLHeadingElement>(null)
  const start=useRef<HTMLButtonElement>(null)
  useEffect(()=>{
    if(point) {
      heading.current?.focus()
      heading.current?.scrollIntoView?.({block:'center'})
    }
  },[point])
  function move(previous:Point[],next?:()=>Point) {
    try {
      setHistory(next?[...previous,next()]:previous)
      setAnswers({});fail('')
      if(!previous.length && !next) start.current?.focus()
    } catch(e) {fail((e as Error).message)}
  }
  function fill() {
    if(point?.kind!=='missing')return
    move(history,()=>point.fill(Object.fromEntries(point.keys.filter(k=>answers[k]).map(k=>{
      const kind=spec.fields[k][1], raw=answers[k]
      return [k,kind==='minutes'?Number(raw):kind==='bool'?raw==='true':raw]
    }))))
  }
  return <section className="sop-guided" aria-label="逐步试走">
    <button ref={start} className="secondary" onClick={()=>point?move([]):move([],()=>guidedTrial(spec,index))}>
      {point?'退出本次模拟':'逐步试走用例 '+(index+1)}</button>
    {point && <>
      <small>本次模拟 · 用例 {index+1}。只用合成资料，逐步选择复核意见，不保存、不办理。编辑或切换会清空。</small>
      {point.steps.length>1 && <details><summary>查看此前 {point.steps.length-1} 步的计算和选择</summary>
        {point.steps.slice(0,-1).map(row=><div key={row.id}>{row.id} · {row.detail} → {row.next}</div>)}
      </details>}
      {latest && <div>{latest.id} · {latest.detail} → {latest.next}</div>}
      <h4 ref={heading} tabIndex={-1}>{point.id} · {point.kind==='end'?'模拟结束':point.kind==='review'?'模拟独立复核':'补齐本次模拟资料'}</h4>
      {point.kind==='end' && <strong>{point.stop}</strong>}
      {point.kind==='missing' && <>
        {point.keys.map(k=>{
          const [name,kind,origin]=spec.fields[k]
          const label=name+'（'+k+'） · '+source[origin]+(kind==='minutes'?' · 0–1440 分钟':'')
          const update=(v:string)=>{setAnswers({...answers,[k]:v});fail('')}
          return <div key={k}>{kind==='bool'?choice(label,answers[k]??'',truth,update,true):
            <label className="field">{label}<input type={kind==='date'?'date':kind==='minutes'?'number':'text'}
              min={kind==='minutes'?0:undefined} max={kind==='minutes'?1440:undefined}
              value={answers[k]??''} onChange={e=>update(e.target.value)}/></label>}</div>
        })}
        <button className="primary" onClick={fill}>补齐并继续模拟</button>
      </>}
      {point.kind==='review' && <>
        <ul>{point.items.map((item,i)=><li key={i}>{item}</li>)}</ul>
        <div className="sop-links">
          <button className="primary" onClick={()=>move(history,()=>point.decide('pass'))}>模拟通过</button>
          <button className="secondary" onClick={()=>move(history,()=>point.decide('return'))}>模拟退回</button>
        </div>
      </>}
      {history.length>1 && <button className="text-btn" onClick={()=>move(history.slice(0,-1))}>回到上一步重选</button>}
    </>}
    {error && <div role="alert">{error}</div>}
  </section>
}

function Samples({spec:s,index,choose,edit,generation}:{generation:number;spec:Spec;index:number;choose:(i:number)=>void;edit:(fn:(d:Spec)=>void)=>void}) {
  const sample=s.cases[index]
  return <>
    <h3>合成用例</h3>
    <div className="sop-sample">{choice('选择用例',String(index),Object.fromEntries(s.cases.map((c,i)=>[i,'用例 '+(i+1)+(c[2]?' · 原预期 '+c[2]:'')])),v=>choose(Number(v)))}</div>
    {sample && !inspect(s).length && <GuidedTrial key={'walk-'+generation+'-'+index} spec={s} index={index}/>}
    {sample && <strong>编辑原用例 {index+1}</strong>}
    {sample && Object.entries(s.fields).map(([k,[name,kind,origin]])=>{
      const value=Object.hasOwn(sample[0],k)?sample[0][k]:s.input[k]
      const label=name+' · '+source[origin]
      const update=(v:string)=>edit(d=>{d.cases[index][0][k]=v===''?null:kind==='bool'?v==='true':kind==='minutes'?Number(v):v})
      return <div key={k}>{kind==='bool'?choice(label,String(value??''),truth,update,true):
        <label className="field">{label}<input type={kind==='date'?'date':kind==='minutes'?'number':'text'} value={String(value??'')}
          min={kind==='minutes'?0:undefined} max={kind==='minutes'?1440:undefined} onChange={e=>update(e.target.value)}/></label>}</div>
    })}
    {sample && Object.entries(s.nodes).map(([id,node])=>node[1]==='review' && <div key={id}>
      {choice('步骤 '+id+' 模拟意见 · '+node[2].join('、'),reviewOpinions(s,sample)[id]??'wait',
        {wait:'等待接手',pass:'通过',return:'退回'},v=>edit(d=>{
          const opinions=reviewOpinions(d,d.cases[index])
          if(v==='pass'||v==='return')opinions[id]=v
          else delete opinions[id]
          d.cases[index][1]=opinions
        }))}
    </div>)}
    {sample && <Expectation key={generation+'-'+index} spec={s} index={index} apply={value=>edit(d=>{d.cases[index][2]=value})}/>}
    <button className="secondary" disabled={s.cases.length>=16} onClick={()=>{
      edit(d=>{d.cases.push([{},null,''])}); choose(s.cases.length)
    }}>添加合成用例</button>
  </>
}

// Show the changed passage immediately, even near the end of a long paragraph.
function Passage({name,value,other}:{name:string;value:string;other?:string}) {
  const ref=useRef<HTMLParagraphElement>(null)
  let start=0,end=value.length
  if(other!==undefined) {
    while(start<end && value[start]===other[start]) start++
    while(end>start && other.length-(value.length-end)>start && value[end-1]===other[other.length-(value.length-end)-1]) end--
  }
  useEffect(()=>{
    const box=ref.current, mark=box?.querySelector('mark')
    if(box && mark) box.scrollTop=mark.offsetTop-24
  },[value,other])
  return <p ref={ref} tabIndex={0} className="sop-quote">{name} · {value.length>120 && other!==undefined?
    <>{value.slice(0,start)}<mark>{value.slice(start,end)||'▏'}</mark>{value.slice(end)}</>:value||'（空）'}</p>
}

function Comparison({saved,current,index,conflict}:{saved:Draft;current:Spec;index:number;conflict:boolean}) {
  const rows=changes(saved.spec,current)
  const [pair,show]=useState<ReturnType<typeof compareTrial>>()
  const [error,fail]=useState('')
  const blocked=inspect(saved.spec).length>0
  function run() {
    try {show(compareTrial(saved.spec,current,index));fail('')}
    catch(e){fail((e as Error).message)}
  }
  return <section className="sop-comparison">
    <h3>{conflict?'对照最新稿':'对照保存稿'} · 修订 {saved.revision}</h3>
    {rows.length ? <details open>
      <summary>{rows.length} 处变化 · 保存稿 → 编辑稿</summary>
      {rows.map(({label,before,after})=><div key={label} className="sop-change">
        <b>{before===undefined?'新增 ':after===undefined?'删除 ':''}{label}</b>
        {before!==undefined && <Passage name="保存稿" value={before} other={after}/>}
        {after!==undefined && <Passage name="编辑稿" value={after} other={before}/>}
      </div>)}
    </details>:<p>与保存稿一致</p>}
    {blocked?<p>保存稿有未修正的步骤，暂不能对照试走。</p>:
      current.cases[index] && <button className="secondary" disabled={!!inspect(current).length} onClick={run}>用当前用例对照试走</button>}
    {error && <p role="alert">{error}</p>}
    {pair && <div role="status">
      <h4>用例 {index+1} · 同一份编辑稿输入和模拟意见</h4>
      {!!pair.missing.length && <p>保存稿字段已移除或类型不同，按缺值处理：{pair.missing.join('、')}</p>}
      {[pair.before,pair.after].map((trace,i)=><div key={i}>
        <b>{i?'编辑稿':'保存稿 · 修订 '+saved.revision}</b>
        <p>{trace.path.join(' → ')}</p><p>停止原因 · {trace.stop}</p>
        <details><summary>查看逐步判断</summary>{trace.steps.map(row=><p key={row.id}>{row.id} · {row.detail} → {row.next}</p>)}</details>
      </div>)}
    </div>}
  </section>
}

type Summary=Extract<ReturnType<typeof import('../workflows/procedure.ts').procedureImpact>,{status:'ready'}>
type Review=Summary & {id:string;revision:number;versions:number[];reviewId:string;sourceVersion?:number}
const stops={
  changed:'影响已变化或上次核对已失效，请重新预览。',
  unsupported:'尚未支持计划绑定，暂时无法核对。',
  unavailable:'无法核对完整影响，请稍后重新预览。',
  'check-evidence':'目标依据不全或已失效，请核实后重新预览。',
  'invalid-target':'目标版本不可用，请核对步骤或改选版本。',
  'keep-draft-or-cancel':'无法保留当前草稿，请重新预览。'
}

function ImpactPreview({draft,denied,changed}:{draft:Draft;denied:()=>void;changed:()=>void}) {
  const [review,show]=useState<Review>()
  const [version,select]=useState('')
  const [error,fail]=useState('')
  const [loading,wait]=useState(false)
  const seq=useRef(0)
  function clear() {
    seq.current++
    show(undefined);fail('');wait(false)
  }
  useEffect(()=>()=>{seq.current++},[])
  async function preview(kind:Summary['action']) {
    const {id,revision}=draft
    const ticket=++seq.current
    const target=kind==='rollback'?Number(version):undefined
    const reviewId=review?.action===kind?review.reviewId:undefined
    show(undefined);fail('');wait(true)
    let timer:ReturnType<typeof setTimeout>|undefined
    try {
      const result=await Promise.race([request<Review|{status:keyof typeof stops}>('/workflows','POST',
        {action:'procedureImpact',id,revision,kind,version:target,reviewId}),new Promise<never>((_,reject)=>{
          timer=setTimeout(()=>reject(Error()),10000)
        })])
      if(ticket!==seq.current)return
      if(result.status!=='ready') {
        fail(Object.hasOwn(stops,result.status)?stops[result.status]:stops.unavailable)
        return
      }
      const count=(n:number)=>Number.isSafeInteger(n)&&n>=0
      const positive=(n:number)=>count(n)&&n>0
      if(result.id!==id || result.revision!==revision || result.action!==kind || !result.reviewId
        || !Array.isArray(result.groups) || !Array.isArray(result.versions)
        || !result.versions.every(positive) || !positive(result.target) || result.open!==(kind!=='pause')
        || (result.current!==null && !positive(result.current))
        || ![result.bindings,result.pause,result.remainPaused,result.retainItems,result.stopDeliveries].every(count)
        || result.groups.some(g=>!positive(g.version)||![g.enabled,g.paused,g.pending,g.running].every(count))
        || result.sourceVersion!==target || (target!==undefined && !result.versions.includes(target))) {fail(stops.unavailable);return}
      show(result)
      if(target===undefined)select('')
    } catch(e) {
      if(ticket!==seq.current)return
      if(e instanceof ApiError) {
        if([401,403,404].includes(e.status??0)){denied();return}
        if(e.status===409){changed();return}
      }
      fail(stops.unavailable)
    } finally {
      clearTimeout(timer)
      if(ticket===seq.current)wait(false)
    }
  }
  return <section className="sop-impact" aria-label="保存稿影响">
    <div className="wf-row">
      <strong>合成预览 · 不执行变更</strong>
      <button className="secondary" disabled={loading} onClick={()=>preview('publish')}>预览发布影响</button>
      <button className="secondary" disabled={loading} onClick={()=>preview('pause')}>预览暂停影响</button>
      <label>回退来源 <input aria-label="回退来源版本" type="number" min="1" step="1" placeholder="版本号"
        list="sop-versions" value={version} onChange={e=>{select(e.target.value);clear()}}/></label>
      <datalist id="sop-versions">{review?.versions.map(v=><option key={v} value={v}/>)}</datalist>
      <button className="secondary" disabled={loading||!Number.isSafeInteger(+version)||+version<1}
        onClick={()=>preview('rollback')}>预览回退影响</button>
    </div>
    {loading && <p role="status">正在核对保存稿… <button className="text-btn" onClick={clear}>取消核对</button></p>}
    {error && <p role="alert">{error}</p>}
    {review && <div role="status">
      <div className="wf-row"><strong>修订 {review.revision} · {review.current===null?'首次发布':'当前 v'+review.current} · {
        review.action==='pause'?'拟暂停新提交与退回重提':(review.action==='rollback'?'拟从 v'+version+' 回退，保留草稿副本，':'拟发布，')+'新提交与退回重提使用 v'+review.target}</strong>
        <button className="text-btn" onClick={()=>preview(review.action)}>重新核对影响</button>
        <button className="text-btn" onClick={clear}>收起预览</button></div>
      <p>在办 {review.retainItems} 项保留原版。在途 {review.stopDeliveries} 次停止后续投递，按原记录查账。</p>
      <p>绑定计划 {review.bindings} 份转待核对，{review.pause} 份将暂停，{review.remainPaused} 份继续停用。
        {review.open?'计划所有人核对并改绑后，需另行启用。':'暂停期间不能启用。'}</p>
      {review.groups.map(g=><div key={g.version}>v{g.version} · 启用 {g.enabled} · 暂停 {g.paused} · 待核对 {g.pending} · 在途 {g.running}</div>)}
      <p className="caption">可回退版本 · {review.versions.map(v=>'v'+v).join('、')||'暂无'}。仅反映本次读取，情况变化后请重新核对。</p>
    </div>}
  </section>
}

export function Procedures({denied,impactPreview}:{denied:()=>void;impactPreview?:boolean}) {
  const [draft,set]=useState<Draft>()
  const [list,show]=useState<Entry[]>()
  const [more,nextPage]=useState(false)
  const [dirty,mark]=useState(false),[busy,wait]=useState(false),[discard,confirm]=useState(false)
  const [unknown,pending]=useState(''),[error,fail]=useState(''),[notice,tell]=useState('')
  const [index,pick]=useState(0),[active,focus]=useState('')
  const [result,report]=useState<Result>()
  const [stale,setStale]=useState(false)
  const [baseline,remember]=useState<Draft>()
  const [generation,reset]=useState(0)
  const [conflict,compare]=useState<Draft>()
  const [hidden,hide]=useState(false)
  const seq=useRef(0)
  const visible=!!draft||!!list
  useEffect(()=>{
    if (!visible) return
    let current=true, checking=false
    async function verify() {
      if(checking)return
      checking=true
      try {
        const panel=await request<{admin:boolean}>('/workflows')
        if(current&&!panel.admin)denied()
      } catch(e) {
        if(current && e instanceof ApiError && (e.status===401||e.status===403))denied()
      } finally {checking=false}
    }
    const timer=setInterval(verify,10000)
    window.addEventListener('focus',verify)
    return ()=>{current=false;clearInterval(timer);window.removeEventListener('focus',verify)}
  },[visible,denied])
  useEffect(()=>()=>{seq.current++},[])
  function start(d:Draft) {
    setStale(false);remember(d.revision?d:undefined);reset(v=>v+1)
    set(d);focus(d.spec.start);mark(!d.revision);pick(0);report(undefined);show(undefined);compare(undefined)
    fail('');tell('');confirm(false)
  }
  function select(id:string,link=false) {
    focus(id)
    setTimeout(()=>{
      const root=document.querySelector('.sop-step')
      const target=link ? Array.from(root?.querySelectorAll('label')??[]).find(l=>/去向|下一步/.test(l.firstChild?.textContent??'')) : undefined
      const field=target?.querySelector('select')??document.querySelector<HTMLElement>(id?'.sop-step select':'.sop-start select')
      field?.focus()
      field?.scrollIntoView?.({block:'center'})
    },0)
  }
  function edit(fn:(s:Spec)=>void) {
    const spec=structuredClone(draft!.spec)
    // Bind a one-step sample before editing the graph. A removed step must lose its opinion.
    for (const sample of spec.cases) sample[1]=reviewOpinions(spec,sample)
    fn(spec)
    for (const sample of spec.cases) {
      const opinions=reviewOpinions(spec,sample)
      for (const id of Object.keys(opinions)) if(spec.nodes[id]?.[1]!=='review')delete opinions[id]
    }
    reset(v=>v+1)
    set({...draft!,spec});mark(true);report(undefined);tell('');fail('');confirm(false)
  }
  async function call<T>(action:string,body:object,accept:(data:T)=>void) {
    const ticket=++seq.current
    wait(true);fail('');tell('')
    let timer:ReturnType<typeof setTimeout>|undefined
    try {
      const data=await Promise.race([request<T>('/workflows','POST',{action,...body}),new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>reject(Error('请求超时')),10000)
      })])
      if(ticket===seq.current) accept(data)
    } catch(e) {
      if(ticket!==seq.current)return
      const status=e instanceof ApiError?e.status:undefined
      if(status===401||status===403||status===404){denied();return}
      if(action==='saveProcedure' && status!==400 && status!==409) pending((body as {requestId:string}).requestId)
      if(status===409 && draft && action!=='procedureReceipt' && action!=='openProcedure') {
        report(undefined);remember(undefined);setStale(true)
        await readSaved(draft,true)
      } else fail(e instanceof Error?e.message:'请稍后再试')
    } finally {clearTimeout(timer);if(ticket===seq.current)wait(false)}
  }
  function readSaved(local:Draft,requireNewer=false) {
    return call<Draft>('openProcedure',{id:local.id},latest=>{
      if(latest.id!==local.id || !Number.isSafeInteger(latest.revision) || latest.revision<local.revision || !latest.spec ||
        (requireNewer && latest.revision===local.revision)) {fail('未读到匹配的保存稿，请重新读取。');return}
      parseSpec(latest.spec)
      setStale(false);reset(v=>v+1)
      if(latest.revision>local.revision) {
        compare(latest);mark(true);fail('已有新修订，本地内容仍保留。')
      } else remember(latest)
    })
  }
  function save() {
    if(!draft||busy)return
    try {parseSpec(draft.spec)} catch(e){fail((e as Error).message);return}
    const requestId=unknown||crypto.randomUUID()
    void call<{id:string;revision:number|null}>(unknown?'procedureReceipt':'saveProcedure',{id:draft.id,revision:draft.revision,spec:encodeSpec(draft.spec),requestId},r=>{
      if(r.id!==draft.id||r.revision!==draft.revision+1){pending(requestId);fail('未查到匹配回执，请继续核对。');return}
      const saved={...draft,revision:r.revision}
      set(saved);pending('');mark(false);remember(undefined);report(undefined)
      void readSaved(saved)
      tell('已保存修订 '+r.revision)
    })
  }
  function browse(after?:string) {
    void call<Entry[]>('listProcedures',{after},rows=>{nextPage(rows.length>30);show([...(after?list!:[]),...rows.slice(0,30)])})
  }
  const savedDraft=conflict??baseline
  const issues=draft?inspect(draft.spec):[]
  useEffect(()=>{
    if(!dirty && !unknown)return
    function warn(e:BeforeUnloadEvent){e.preventDefault();e.returnValue=true}
    window.addEventListener('beforeunload',warn)
    return ()=>window.removeEventListener('beforeunload',warn)
  },[dirty,unknown])
  function close() {
    if(unknown){hide(true);return}
    if(dirty){confirm(true);return}
    set(undefined);remember(undefined);compare(undefined);report(undefined);fail('');confirm(false)
  }
  if(hidden && unknown) return <article className="wf-card sop-home">
    <h2>保存结果待核对</h2>
    <p>此页保留了原请求。离开流程设置将丢失核对入口，请先核对。</p>
    <button className="secondary" onClick={()=>hide(false)}>返回待核对草稿</button>
  </article>
  return <article className="wf-card sop-home">
    <div className="wf-row"><h2>分支 SOP 草稿</h2><button className="secondary" disabled={busy} onClick={()=>browse()}>打开已保存草稿</button></div>
    <p>用合成资料检查条件和去向。仅供本组织流程维护人使用，不发起办理。</p>
    <div className="sop-links">{[...examples,blank].map(s=><button key={s.title} className={s.title?'secondary':'primary'}
      disabled={busy} onClick={()=>start({id:crypto.randomUUID(),revision:0,spec:structuredClone(s)})}>{s.title?'示例 · '+s.title:'空白起草'}</button>)}</div>
    {!draft && error && <p role="alert">{error}</p>}
    {list && !list.length && <p>尚无已保存草稿</p>}
    {list?.map(row=><button key={row.id} disabled={busy} className="secondary" onClick={()=>call<Draft>('openProcedure',{id:row.id},d=>{
      if(d.id!==row.id || !Number.isSafeInteger(d.revision) || d.revision<row.revision){fail('未读到匹配的保存稿，请重新读取。');return}
      parseSpec(d.spec)
      start(d)
    })}>{row.title} · 修订 {row.revision} · {row.id.slice(0,8)}</button>)}
    {list && more && <button className="secondary" disabled={busy} onClick={()=>browse(list.at(-1)!.id)}>查看更多</button>}
    {draft && <Modal title="编辑分支 SOP" busy={busy} close={close}>
      <div className="sop">
        <div className="sop-bar">
          <div className="wf-row"><span role="status">{notice||('修订 '+draft.revision+(dirty?' · 未保存':''))}</span>
            <span>保存后本组织流程维护人可见</span>
            {unknown?<button className="primary" onClick={save}>核对保存结果</button>:<>
              <button className="primary" disabled={!dirty||stale||!!conflict} onClick={save}>保存 SOP 草稿</button>
              <button className="secondary" disabled={dirty||stale||!!issues.length||!draft.spec.cases.length||!!conflict}
                onClick={()=>call<Result>('trialProcedure',{id:draft.id,revision:draft.revision,sample:index},r=>{
                  if(r.id===draft.id&&r.revision===draft.revision&&r.sample===index)report(r)
                  else fail('试走结果不匹配，请重新核对。')
                })}>试走当前用例</button></>}
          </div>
          {error && <p role="alert">{error}</p>}
          {unknown && <p>保存结果未知，请按原请求核对，不会重复保存。</p>}
          {discard && <div className="wf-row">有未保存的修改<button className="secondary" onClick={()=>confirm(false)}>继续编辑</button>
            <button className="text-btn" onClick={()=>{set(undefined);remember(undefined);compare(undefined);report(undefined);fail('');confirm(false)}}>放弃修改并关闭</button></div>}
          {conflict && <div className="wf-row"><button className="secondary" onClick={()=>start(conflict)}>放弃本地并打开修订 {conflict.revision}</button>
            <button className="secondary" onClick={()=>start({...draft,id:crypto.randomUUID(),revision:0})}>保留本地为新草稿</button></div>}
        </div>
        {impactPreview && (dirty||stale||unknown||conflict||!baseline
          ? <p>请先保存并核对最新修订，再重新预览影响。</p>
          : <ImpactPreview key={generation} draft={baseline} denied={denied} changed={()=>{
            report(undefined);remember(undefined);setStale(true);void readSaved(draft,true)
          }}/>)}
        <fieldset disabled={!!unknown} className="sop-panes">
          <div className="sop-builder">
            <label className="field">SOP 标题<input maxLength={80} value={draft.spec.title} onChange={e=>edit(d=>{d.title=e.target.value})}/></label>
            <Builder spec={draft.spec} edit={edit} active={active} select={select}/>
          </div>
          <aside>
            <Coverage key={generation} spec={draft.spec} blocked={!!issues.length} select={select} choose={i=>{pick(i);report(undefined)}}/>
            {savedDraft ? <Comparison key={generation+'-'+index} saved={savedDraft} current={draft.spec} index={index} conflict={!!conflict}/> :
              draft.revision || stale ? <button className="secondary" onClick={()=>readSaved(draft,stale)}>重新读取保存稿对照</button> :
              <p>首次保存后可对照修改前后的路径。</p>}
            {issues.length>0 && <><h3>试走前请修正</h3>{issues.map((i,j)=><button key={j} className="text-btn" onClick={()=>select(i.at,i.message.includes('去向'))}>{i.at} {i.message}</button>)}</>}
            {result && <section role="status"><h3>修订 {result.revision} · 用例 {index+1}</h3>
              <PathResult expected={draft.spec.cases[index][2]} path={result.path} check={checkPath(draft.spec.cases[index][2],result.path)} select={select}/>
              <strong>{result.stop}</strong>
              {result.steps.map(row=><p key={row.id}>{row.id} · {row.detail} → {row.next}{row.skipped?'，未走 '+row.skipped:''}</p>)}</section>}
            <Samples generation={generation} spec={draft.spec} index={index} choose={i=>{pick(i);report(undefined)}} edit={edit}/>
            <p className="muted">仅填合成值，留空可验证缺项。说明按纯文本显示，对照试走仅在本页计算，不保存修改。</p>
          </aside>
        </fieldset>
      </div>
    </Modal>}
  </article>
}
