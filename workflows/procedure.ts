import {invalid, only, text} from './skills.ts'

export type Value = number | string | boolean
export type Field = [string,'date'|'minutes'|'bool'|'text','snapshot'|'input']
export type Step = [string,'days'|'sub',string,string,string,string]
  | [string,'test',string,'lt'|'le'|'eq',number|boolean,string,string]
  | [string,'review',string[],string,string] | [string,'end',string]
export type Opinion = 'pass'|'return'|null
type Opinions = Record<string,Exclude<Opinion,null>>
export type Sample = [Record<string,Value|null>,Opinion|Opinions,string]

// A legacy scalar can identify a reviewer only when there is exactly one review node.
export function reviewOpinions(s:Spec, sample:Sample):Opinions {
  const opinion=sample[1]
  if (!opinion) return {}
  if (typeof opinion==='object') return opinion
  const ids=Object.keys(s.nodes).filter(id=>s.nodes[id][1]==='review')
  return ids.length===1 ? {[ids[0]]:opinion} : {}
}
export type Spec = {
  format:1; title:string; basis:string[]; text:Record<string,string>; fields:Record<string,Field>
  start:string; nodes:Record<string,Step>; input:Record<string,Value>; cases:Sample[]
}
export type Issue = {at:string; message:string}
export const operations = {days:'计算相差天数', sub:'计算分钟差', test:'判断条件', review:'模拟复核', end:'结束'}
export const symbols = {lt:'小于',le:'小于或等于',eq:'等于'}
export const display = (value:Value) => typeof value === 'boolean' ? value ? '是' : '否' : String(value)

function identifier(key:unknown, optional=false) {
  if (optional && key === '') return
  if (typeof key !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(key) || key in Object.prototype)
    invalid('字段、段落或步骤编号无效。')
}
function table(value:unknown, limit:number) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > limit)
    invalid('请核对表格格式，每表最多 ' + limit + ' 项。')
  for (const id of Object.keys(value)) identifier(id)
}
function list(value:unknown, max:number) {
  if (!Array.isArray(value) || value.length > max) invalid('请核对列表，最多 ' + max + ' 项。')
}
function validDate(value:Value) {
  return typeof value === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value) && !value.startsWith('0000')
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value
}
function inputs(s:Spec, values:Sample[0], overrides:boolean) {
  table(values,32)
  for (const [key,value] of Object.entries(values)) {
    const f = s.fields[key]
    if (!f) invalid('合成输入只能使用已声明字段。')
    if (value === null && overrides) continue
    if (value === null || !(f[1] === 'date' ? validDate(value) : f[1] === 'bool' ? typeof value === 'boolean'
      : f[1] === 'minutes' ? typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1440
      : typeof value === 'string' && text(value,f[0],120))) invalid('请核对合成输入「'+f[0]+'」的类型或范围。')
  }
}

// JSON parsing would silently coalesce duplicate object keys. Carry identifiers as rows.
export function encodeSpec(s:Spec) {
  return {...s,text:Object.entries(s.text),fields:Object.entries(s.fields),nodes:Object.entries(s.nodes),
    input:Object.entries(s.input),cases:s.cases.map(([values,opinion,path])=>[
      Object.entries(values),opinion && typeof opinion==='object' ? Object.entries(opinion) : opinion,path])}
}

export function decodeSpec(raw:unknown):Spec {
  if (!raw || typeof raw!=='object' || Array.isArray(raw)) invalid()
  const input=raw as Record<string,unknown>
  function rows(value:unknown,max:number) {
    if (!Array.isArray(value) || value.length>max) invalid('草稿表格格式或行数有误。')
    const seen=new Set<string>()
    for (const row of value) {
      if (!Array.isArray(row) || row.length!==2) invalid('每行需要编号和内容。')
      identifier(row[0])
      if (seen.has(row[0])) invalid('表内编号重复，请重新核对。')
      seen.add(row[0])
    }
    return Object.fromEntries(value)
  }
  if (!Array.isArray(input.cases) || input.cases.length>16) invalid('请提供最多 16 个合成用例。')
  const cases=input.cases.map(c=>{
    if (!Array.isArray(c) || c.length!==3) invalid('合成用例格式无效。')
    const opinion=c[1]
    return [rows(c[0],32),opinion!==null && typeof opinion==='object' ? rows(opinion,64) : opinion,c[2]]
  })
  return parseSpec({...input,text:rows(input.text,32),fields:rows(input.fields,32),nodes:rows(input.nodes,64),
    input:rows(input.input,32),cases})
}

// Reject malformed payloads before graph analysis. Incomplete references remain editable.
export function parseSpec(raw:unknown):Spec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid()
  only(raw as Record<string,unknown>,'format','title','basis','text','fields','start','nodes','input','cases')
  const s = raw as Spec
  if (s.format !== 1) invalid('草稿格式版本无效。')
  text(s.title,'流程标题',80)
  list(s.basis,8)
  for (const b of s.basis) text(b,'合成依据',80)
  table(s.text,32)
  for (const p of Object.values(s.text)) text(p,'工作说明',16000)
  table(s.fields,32)
  for (const f of Object.values(s.fields)) {
    if (!Array.isArray(f) || f.length !== 3 || !['date','minutes','bool','text'].includes(f[1])
      || !['snapshot','input'].includes(f[2])) invalid('字段定义无效。')
    text(f[0],'字段名称',60)
  }
  identifier(s.start,true)
  table(s.nodes,64)
  for (const [key,n] of Object.entries(s.nodes)) {
    if (!Array.isArray(n)) invalid()
    identifier(n[0],true)
    switch (n[1]) {
      case 'days': case 'sub':
        if (n.length !== 6) invalid()
        for (const id of n.slice(2)) identifier(id,true)
        break
      case 'test':
        if (n.length !== 7 || !['lt','le','eq'].includes(n[3]) ||
          !(typeof n[4] === 'boolean' || Number.isSafeInteger(n[4]))) invalid('步骤 '+key+' 的条件无效。')
        identifier(n[2],true); identifier(n[5],true); identifier(n[6],true)
        break
      case 'review':
        if (n.length !== 5) invalid()
        list(n[2],12)
        if (!n[2].length) invalid('步骤 '+key+' 需要核对项。')
        for (const item of n[2]) text(item,'核对项',120)
        identifier(n[3],true); identifier(n[4],true)
        break
      case 'end':
        if (n.length !== 3) invalid()
        text(n[2],'步骤 '+key+' 的结果',400)
        break
      default: invalid('步骤 '+key+' 不支持此操作。')
    }
  }
  inputs(s,s.input,false)
  list(s.cases,16)
  for (const c of s.cases) {
    if (!Array.isArray(c) || c.length !== 3
      || typeof c[2] !== 'string' || !/^[?a-zA-Z0-9_ ]{0,2200}$/.test(c[2])) invalid('合成用例格式无效。')
    inputs(s,c[0],true)
    const opinion=c[1]
    if (opinion!==null && typeof opinion==='object') {
      table(opinion,64)
      for (const [id,value] of Object.entries(opinion)) {
        if (s.nodes[id]?.[1]!=='review' || (value!=='pass' && value!=='return'))
          invalid('请按复核步骤选择模拟意见。')
      }
    } else if (opinion!==null && opinion!=='pass' && opinion!=='return') invalid('模拟意见无效。')
  }
  if (new TextEncoder().encode(JSON.stringify(s)).length > 110000) invalid('草稿过长，请缩短说明或减少用例。')
  return s
}

export function edges(n:Step) {
  return n[1] === 'test' ? [n[5],n[6]] : n[1] === 'review' ? [n[3],n[4]] : n[1] === 'end' ? [] : [n[5]]
}

// Intersect incoming definitions in topological order. Never enumerate paths.
export function inspect(s:Spec) {
  const issues:Issue[] = []
  const add = (at:string,message:string) => issues.push({at,message})
  const products = new Set<string>()
  const parents = new Map<string,string[]>()
  const done = new Set<string>(), visiting = new Set<string>(), order:string[] = []
  function visit(id:string) {
    if (done.has(id)) return
    visiting.add(id)
    const n = s.nodes[id]
    if (!s.text[n[0]]) add(id,'请重新关联工作说明')
    if (n[1] === 'days' || n[1] === 'sub') {
      if (!n[4] || products.has(n[4]) || s.fields[n[4]]) add(id,'计算结果名称缺失或重复')
      products.add(n[4])
    }
    for (const next of edges(n)) {
      if (!s.nodes[next]) { add(id,'请补全去向'); continue }
      if (visiting.has(next)) { add(id,'连回 '+next+' 形成环，请改去向'); continue }
      const from = parents.get(next) ?? []
      from.push(id); parents.set(next,from)
      visit(next)
    }
    if (n[1] === 'review' && s.nodes[n[4]]?.[1] !== 'end') add(id,'退回应指向结束步骤')
    visiting.delete(id); done.add(id); order.push(id)
  }
  if (s.nodes[s.start]) visit(s.start)
  else add('','请选择起点')
  for (const id of Object.keys(s.nodes)) if (!done.has(id)) add(id,'从起点无法到达，请连接或删除')
  const available = new Map<string,Set<string>>()
  for (const id of order.reverse()) {
    const n = s.nodes[id], from = parents.get(id) ?? []
    const values = new Set([...products].filter(k => from.length && from.every(p => available.get(p)?.has(k))))
    if (n[1] === 'days' || n[1] === 'sub') {
      const type = n[1] === 'days' ? 'date' : 'minutes'
      if ([n[2],n[3]].some(k => s.fields[k]?.[1] !== type)) add(id,'请选择两个同单位的输入字段')
      values.add(n[4])
    } else if (n[1] === 'test') {
      const type = s.fields[n[2]]?.[1]
      if (type === 'bool' ? n[3] !== 'eq' || typeof n[4] !== 'boolean'
        : (type !== 'minutes' && !values.has(n[2])) || typeof n[4] !== 'number')
        add(id,'请核对条件类型，计算值须在每条来路上都已得到')
    }
    available.set(id,values)
  }
  return issues
}

export type Trace = {path:string[]; steps:{id:string; detail:string; next?:string; skipped?:string}[]; stop:string}
export function trial(s:Spec, sample:Sample):Trace {
  if (inspect(s).length) invalid('请先修正草稿中标出的步骤。')
  return walk(s,sample)
}

type TrialPoint = Trace & {id:string} & (
  | {kind:'missing'; keys:string[]; fill:(values:Record<string,Value>)=>TrialPoint}
  | {kind:'review'; items:string[]; decide:(choice:'pass'|'return')=>TrialPoint}
  | {kind:'end'}
)

// Each continuation captures only the choices up to its stop. Reusing an earlier
// point cannot carry later answers across a branch, even if the paths rejoin.
export function guidedTrial(s:Spec,index:number):TrialPoint {
  parseSpec(s)
  const sample=s.cases[index]
  if(!sample) invalid('请先选择合成用例。')
  function run(values:Sample[0],opinions:Opinions):TrialPoint {
    const trace=trial(s,[values,opinions,''])
    const id=trace.path[trace.steps.length]
    const node=s.nodes[id]
    if(node[1]==='end') return {...trace,id,kind:'end'}
    if(node[1]==='review') return {...trace,id,kind:'review',items:node[2],
      decide:choice=>run(values,{...opinions,[id]:choice})}
    // walk appends one ?field marker per missing operand, including repeats.
    const keys=[...new Set(trace.path.slice(trace.steps.length+1).map(token=>token.slice(1)))]
    return {...trace,id,kind:'missing',keys,fill:answers=>{
      if(Object.keys(answers).length!==keys.length || keys.some(k=>!Object.hasOwn(answers,k)))
        invalid('请补齐当前步骤的全部缺项。')
      inputs(s,answers,false)
      return run({...values,...answers},opinions)
    }}
  }
  return run({...sample[0]}, {})
}

// Record the chosen outlet before two different outcomes can converge on the same step.
function walk(s:Spec,sample:Sample,branch?:(id:string,outlet:0|1)=>void):Trace {
  const opinions=reviewOpinions(s,sample)
  const values:Sample[0] = {...s.input,...sample[0]}
  const steps:Trace['steps'] = [], path:string[] = []
  const source = (k:string) => {
    const f = s.fields[k]
    return (f ? f[0]+(f[2] === 'snapshot' ? '（合成快照）' : '（模拟输入）') : '计算值 '+k)+' '+display(values[k]!)
  }
  let id = s.start
  for (let budget=64; budget>0; budget--) {
    const n = s.nodes[id]
    path.push(id)
    const keys = n[1] === 'test' ? [n[2]] : n[1] === 'days' || n[1] === 'sub' ? [n[2],n[3]] : []
    const missing = keys.filter(k => values[k] == null)
    if (missing.length) {
      path.push(...missing.map(k => '?'+k))
      return {steps,path,stop:id+' 待补充 '+missing.map(k => s.fields[k][0]).join('、')}
    }
    if (n[1] === 'end') return {steps,path,stop:n[2]}
    if (n[1] === 'days' || n[1] === 'sub') {
      const number = (k:string) => n[1] === 'days' ? Date.parse(String(values[k]))/86400000 : Number(values[k])
      values[n[4]] = number(n[2])-number(n[3])
      steps.push({id,detail:source(n[2])+' − '+source(n[3])+' = '+source(n[4]),next:n[5]})
      id = n[5]
    } else {
      let yes:boolean, detail:string
      if (n[1] === 'review') {
        if (!opinions[id]) return {steps,path,stop:id+' 等待独立复核人接手（模拟） · '+n[2].join('、')}
        yes = opinions[id] === 'pass'
        detail = '独立复核人模拟'+(yes?'通过':'退回')+' · '+n[2].join('、')
      } else if (n[1] === 'test') {
        const value = values[n[2]]!
        yes = n[3] === 'eq' ? value === n[4] : n[3] === 'lt' ? Number(value)<Number(n[4]) : Number(value)<=Number(n[4])
        detail = source(n[2])+' '+symbols[n[3]]+' '+display(n[4])+(yes?'，成立':'，不成立')
      } else invalid()
      branch?.(id,yes?0:1)
      const [a,b] = edges(n)
      steps.push({id,detail,next:yes?a:b,skipped:yes?b:a})
      id = yes?a:b
    }
  }
  invalid('已达到试走上限。')
}

export function checkPath(expected:string, path:string[]) {
  const wanted=expected.trim() ? expected.trim().split(/ +/) : []
  if(!wanted.length) return {status:'未设预期'} as const
  let i=0
  while(i<wanted.length && wanted[i]===path[i]) i++
  if(i===wanted.length && i===path.length) return {status:'一致'} as const
  // Missing markers belong to the stop step. The preceding node chose the differing outlet.
  let previous=i-1
  while(previous>=0 && path[previous].startsWith('?')) previous--
  return {status:'不同',position:i+1,expected:wanted[i],actual:path[i],at:path[previous]} as const
}

export function coverage(s:Spec) {
  parseSpec(s)
  if (inspect(s).length) invalid('请先修正草稿中标出的步骤。')
  if (!s.cases.length) invalid('请先添加合成用例。')
  const targets=new Map<string,{id:string;label:string;hits:number[]}[]>()
  for(const [id,node] of Object.entries(s.nodes)) {
    const labels=node[1]==='end' ? ['结束 · '+node[2]] :
      node[1]==='test' ? ['成立 → '+node[5],'不成立 → '+node[6]] :
      node[1]==='review' ? ['通过 → '+node[3],'退回 → '+node[4]] : []
    targets.set(id,labels.map(label=>({id,label,hits:[]})))
  }
  const runs=s.cases.map((sample,index)=>{
    const sharedExits:{id:string;label:string}[]=[]
    const {path,steps,stop}=walk(s,sample,(id,outlet)=>{
      const target=targets.get(id)![outlet]
      target.hits.push(index+1)
      const [a,b]=edges(s.nodes[id])
      if(a===b) sharedExits.push({id,label:target.label})
    })
    // Each completed step consumes one path entry. Missing field markers follow the stop.
    const id=path[steps.length]
    const op=s.nodes[id][1]
    if(op==='end') targets.get(id)![0].hits.push(index+1)
    return {index,id,path,stop,sharedExits,check:checkPath(sample[2],path),state:op==='end'?'已结束':op==='review'?'待复核':'缺输入'}
  })
  return {runs,targets:[...targets.values()].flat()}
}

// A3A 的两份合成夹具。仅供起草和模拟。
export const examples:Spec[] = [
{format:1,title:"合同续签预检",
  "basis":["R7","续签说明@3"],
  "text":{"t":"按合同快照核对到期日。已过期转人工，超过30天暂不进入窗口。","r":"窗口内有异常先核实，无异常请另一人复核材料。"},
  "fields":{"due":["到期日","date","snapshot"],"asOf":["基准日","date","snapshot"],"issue":["有异常","bool","input"]},
  "start":"D",
  "nodes":{
    "D":["t","days","due","asOf","left","P"],
    "P":["t","test","left","lt",0,"X","W"],
    "X":["t","end","人工核实合同状态"],
    "W":["t","test","left","le",30,"I","O"],
    "O":["t","end","窗口外"],
    "I":["r","test","issue","eq",true,"H","R"],
    "H":["r","end","人工核实异常"],
    "R":["r","review",["合同快照一致","异常已核对"],"A","B"],
    "A":["r","end","预检材料已复核"],
    "B":["r","end","退回补正"]
  },
  "input":{"asOf":"2026-12-01","due":"2026-12-31","issue":false},
  "cases":[
    [{},null,"D P W I R"],
    [{},"pass","D P W I R A"],
    [{"due":"2026-12-01"},"return","D P W I R B"],
    [{"due":"2026-11-30"},null,"D P X"],
    [{"due":"2027-01-01"},null,"D P W O"],
    [{"issue":true},null,"D P W I H"],
    [{"due":null},null,"D ?due"],
    [{"issue":null},null,"D P W I ?issue"]
  ]
},
{format:1,title:"一天考勤差额",
  "basis":["A8","考勤说明@2"],
  "text":{"t":"逐日比对应计和实际分钟。无差额结束，有差额核对来源。"},
  "fields":{"expected":["应计","minutes","snapshot"],"actual":["实际","minutes","snapshot"]},
  "start":"M",
  "nodes":{
    "M":["t","sub","actual","expected","delta","Z"],
    "Z":["t","test","delta","eq",0,"E","R"],
    "E":["t","end","当日无差额"],
    "R":["t","review",["排班及请假版本一致","补卡已核实"],"A","B"],
    "A":["t","end","差额已核对"],
    "B":["t","end","退回补证"]
  },
  "input":{"expected":480,"actual":460},
  "cases":[
    [{},null,"M Z R"],
    [{},"return","M Z R B"],
    [{"actual":500},"pass","M Z R A"],
    [{"actual":480},null,"M Z E"],
    [{"actual":null},null,"M ?actual"]
  ]
},
]

// Compare by stable identifiers. Object insertion order and legacy opinion encoding
// are presentation details, while the order of review items is visible to the reader.
function comparisonRows(s:Spec) {
  const rows = new Map<string,string>()
  rows.set('标题',s.title)
  rows.set('起点',s.start)
  s.basis.forEach((v,i)=>rows.set('依据 '+(i+1),v))
  for(const [id,p] of Object.entries(s.text)) rows.set('段落 '+id,p)
  const kinds={minutes:'分钟',date:'日期',bool:'是或否',text:'短文本'}
  for(const [id,[name,kind,origin]] of Object.entries(s.fields))
    rows.set('字段 '+id,name+' · '+kinds[kind]+' · '+(origin==='input'?'模拟输入':'合成快照'))
  for(const [id,n] of Object.entries(s.nodes)) {
    const label='步骤 '+id
    rows.set(label,operations[n[1]]+' · 段落 '+n[0])
    const put=(key:string,value:string)=>rows.set(label+' · '+key,value)
    switch(n[1]) {
      case 'end': put('结束结果',n[2]); break
      case 'review':
        n[2].forEach((v,i)=>put('复核项 '+(i+1),v))
        put('通过去向',n[3]); put('退回去向',n[4]); break
      case 'test':
        put('条件',n[2]+' '+symbols[n[3]]+' '+(Number.isNaN(n[4])?'未填':display(n[4])))
        put('成立去向',n[5]); put('不成立去向',n[6]); break
      default:
        put('计算',n[2]+' − '+n[3]+' → '+n[4]); put('下一步',n[5])
    }
  }
  for(const [key,value] of Object.entries(s.input)) rows.set('默认输入 '+key,display(value))
  s.cases.forEach((sample,i)=>{
    const label='用例 '+(i+1)+' · '
    rows.set(label+'原预期',sample[2])
    for(const [key,v] of Object.entries(sample[0])) rows.set(label+'输入 '+key,v===null?'留空':typeof v==='string'?'“'+v+'”':display(v))
    for(const [id,v] of Object.entries(reviewOpinions(s,sample))) rows.set(label+'复核 '+id,v==='pass'?'通过':'退回')
  })
  return rows
}

export function changes(saved:Spec,current:Spec) {
  const a=comparisonRows(saved), b=comparisonRows(current)
  return [...new Set([...a.keys(),...b.keys()])].flatMap(label=>{
    const before=a.get(label), after=b.get(label)
    return before===after?[]:[{label,before,after}]
  })
}

export function compareTrial(saved:Spec,current:Spec,index:number) {
  parseSpec(current)
  const sample=current.cases[index]
  if(!sample) invalid('请选择合成用例。')
  const values={...current.input,...sample[0]}
  const opinions=reviewOpinions(current,sample)
  // Do not let a saved default fill in an input missing from the current case.
  const missing:string[]=[]
  const shared:Sample[0]={}
  for(const [key,[name,kind]] of Object.entries(saved.fields)) {
    if(current.fields[key]?.[1]!==kind) {
      missing.push(name)
      shared[key]=null
    } else shared[key]=values[key]??null
  }
  return {before:trial(saved,[shared,opinions,'']),after:trial(current,[values,opinions,'']),missing}
}

// Internal, pre-authorized server snapshots only. Never accept these rows from a client.
type ImpactScope = {tenant:string; procedure:string}
type ImpactRow = ImpactScope & {id:string; revision:number; grant:string}
type Binding = ImpactRow & {version:number|null; state:'enabled'|'paused'|'pending'; wantsEnabled:boolean}
type Reference = {
  key:string; employee:string; scope:string; document:string; version:number; paragraph:string
  fact:string; chain:string
}
type Evidence = ImpactScope & Reference & {
  grant:string; status:'valid'|'withdrawn'|'expired'|'superseded'|'unverified'
}
export type ImpactSnapshot = ImpactScope & {
  actor:string; grant:string; revision:number; complete:boolean
  action:{kind:'publish'}|{kind:'pause'}|{kind:'rollback'; version:number; keepDraft:boolean}
  current:number|null; open:boolean; history:{version:number; spec:Spec; references:Reference[]}[]
  draft:{revision:number; spec:Spec; references:Reference[]}|null
  items:(ImpactRow & {version:number; state:string})[]
  bindings:{status:'unsupported'|'unavailable'}|{
    status:'complete'; plans:Binding[]; runs:(ImpactRow & {version:number; state:string})[]
  }
  evidence:Evidence[]
}
type ImpactGroup = {version:number; enabled:number; paused:number; pending:number; running:number}
type ImpactSummary = {
  status:'ready'; action:ImpactSnapshot['action']['kind']; current:number|null; target:number
  draft:'publish'|'keep-copy'|'unchanged'; open:boolean; retainItems:number; stopDeliveries:number
  bindings:number; pause:number; remainPaused:number; groups:ImpactGroup[]
  planPolicy:'review-rebind-then-enable'|'blocked'
}
type ImpactResult = ImpactSummary | {status:'unsupported'|'unavailable'|'invalid-target'|'keep-draft-or-cancel'|'check-evidence'|'changed'}

const positive=(n:number)=>Number.isSafeInteger(n) && n>0
const present=(v:string)=>typeof v==='string' && v.trim().length>0
const unique=(values:unknown[])=>new Set(values).size===values.length
function ordered<T>(rows:T[],key:(row:T)=>string) {
  return rows.toSorted((a,b)=>key(a)<key(b) ? -1 : key(a)>key(b) ? 1 : 0)
}

// Keep the comparison material private. Dictionary order is incidental, step operands and case order are not.
export function impactComparison(snapshot:ImpactSnapshot) {
  const bindings=snapshot.bindings
  if(bindings.status!=='complete') return
  const byId=(row:ImpactRow)=>row.id
  const content=(v:{spec:Spec; references:Reference[]})=>({...v,references:ordered(v.references,r=>r.key)})
  return JSON.stringify({...snapshot,history:snapshot.history.toSorted((a,b)=>a.version-b.version).map(content),
    draft:snapshot.draft && content(snapshot.draft),
    evidence:ordered(snapshot.evidence,row=>row.key),items:ordered(snapshot.items,byId),
    bindings:{plans:ordered(bindings.plans.filter(p=>p.version!==null),byId),runs:ordered(bindings.runs,byId)}},
    (_,value)=>value && typeof value==='object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]])) : value)
}

function summarizeImpact(s:ImpactSnapshot):ImpactResult {
  const unavailable={status:'unavailable'} as const
  const {action,current,history,draft,bindings,items}=s
  const scoped=(r:ImpactScope)=>r.tenant===s.tenant && r.procedure===s.procedure
  const versions=new Set(history.map(v=>v.version))
  if(s.complete!==true || ![s.tenant,s.procedure,s.actor,s.grant].every(present) || !positive(s.revision)
    || typeof s.open!=='boolean' || (draft!==null && !positive(draft.revision))
    || versions.size!==history.length || history.some(v=>!positive(v.version) || !v.spec)
    || (current===null ? s.open || history.length!==0 : !versions.has(current))) return unavailable
  if(bindings.status==='unsupported') return {status:'unsupported'}
  if(bindings.status!=='complete') return unavailable
  const {plans,runs}=bindings
  for(const rows of [items,plans,runs]) {
    if(!unique(rows.map(r=>r.id)) || rows.some(r=>!scoped(r) || !present(r.id) || !positive(r.revision)
      || !present(r.grant) || !present(r.state))) return unavailable
  }
  if(items.some(r=>!versions.has(r.version)) || runs.some(r=>!versions.has(r.version))) return unavailable
  const groups=new Map<number,ImpactGroup>()
  function group(version:number) {
    if(!groups.has(version)) groups.set(version,{version,enabled:0,paused:0,pending:0,running:0})
    return groups.get(version)!
  }
  let total=0,pause=0
  for(const plan of plans) {
    if(plan.version===null) continue
    if(!versions.has(plan.version) || !['enabled','paused','pending'].includes(plan.state)
      || typeof plan.wantsEnabled!=='boolean'
      || (plan.state==='enabled' && (!s.open || plan.version!==current))
      || (plan.state!=='pending' && plan.wantsEnabled!==(plan.state==='enabled'))) return unavailable
    group(plan.version)[plan.state]++
    total++
    if(plan.state==='enabled') pause++
  }
  for(const run of runs) group(run.version).running++
  let target:number
  if(action.kind==='pause') {
    if(current===null || !s.open) return {status:'invalid-target'}
    target=current
  } else {
    if(action.kind!=='publish' && action.kind!=='rollback') return unavailable
    const source=action.kind==='publish' ? draft : history.find(v=>v.version===action.version)
    const spec=source?.spec
    target=history.reduce((max,v)=>Math.max(max,v.version),0)+1
    if(!spec || !positive(target) || (action.kind==='rollback' && action.version===current))
      return {status:'invalid-target'}
    if(action.kind==='rollback' && draft && action.keepDraft!==true) return {status:'keep-draft-or-cancel'}
    try {
      if(inspect(parseSpec(spec)).length) return {status:'invalid-target'}
    } catch { return {status:'invalid-target'} }
    // Labels in synthetic examples are never proof. Require a complete, independently resolved chain per label.
    const keys=new Set(spec.basis)
    const refs=new Map(source.references.map(r=>[r.key,r]))
    if(!keys.size || keys.size!==spec.basis.length || s.evidence.length!==keys.size
      || source.references.length!==keys.size || s.evidence.some(e=>{
        const ref=refs.get(e.key)
        return !ref || !keys.delete(e.key) || !scoped(e) || e.status!=='valid' || !present(e.grant)
          || !positive(e.version) || ref.version!==e.version
          || (['employee','scope','document','paragraph','fact','chain'] as const)
            .some(k=>!present(e[k]) || ref[k]!==e[k])
      }) || keys.size!==0)
      return {status:'check-evidence'}
  }
  return {status:'ready',action:action.kind,current,target,open:action.kind!=='pause',
    draft:action.kind==='publish' ? 'publish' : action.kind==='rollback' && draft ? 'keep-copy' : 'unchanged',
    retainItems:items.length,stopDeliveries:runs.length,bindings:total,pause,remainPaused:total-pause,
    groups:[...groups.values()].sort((a,b)=>a.version-b.version),
    planPolicy:action.kind==='pause' ? 'blocked' : 'review-rebind-then-enable'}
}

// Recheck against the server's original preview, never against caller-supplied counts.
export function procedureImpact(snapshot:ImpactSnapshot,previous?:ImpactSnapshot):ImpactResult {
  try {
    const result=summarizeImpact(snapshot)
    if(result.status==='ready' && previous!==undefined
      && (summarizeImpact(previous).status!=='ready' || impactComparison(snapshot)!==impactComparison(previous)))
      return {status:'changed'}
    return result
  } catch { return {status:'unavailable'} }
}
