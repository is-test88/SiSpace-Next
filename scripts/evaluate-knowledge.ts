// 只用可公开的虚构资料验证检索和拦截，结果不代表模型回答质量。
import type {Source} from '../contracts.ts'
import {relations,validateGraph,type Fact} from '../knowledge/ontology.ts'
import type {Choice as PolicyChoice} from '../knowledge/policy.ts'
import {relevant,ScopeChoice} from '../platform/evidence.ts'
import {Problem} from '../platform/validation.ts'

function edge(id:string,subject:string,relation:string,object:string,fields:Partial<Fact>={}):Source {
  const quote=subject+relations[relation].label+object+'。'
  const {scope,policy}=fields
  const content=[scope,policy?.from,policy?.until,policy?.region,policy?.company,policy?.people,quote].filter(Boolean).join('。')
  const input={version:1,confirmed:true,facts:[{part:1,subject,relation,object,quote,aliases:[],...fields}]}
  return {id,title:'样本'+id,content,graph:validateGraph(input,[{content}])[0]}
}
const rows=[
  edge('entry','目标变更','governedBy','沟通办法',{aliases:['目标调整']}),
  edge('who','沟通办法','appliesTo','业务团队'),
  edge('doc','沟通办法','requires','变更单'),
  edge('except','沟通办法','excepts','模拟演练'),
  edge('flow','沟通办法','follows','确认流程'),
  edge('step','确认流程','hasStep','核对明细'),
  edge('owner','确认流程','handledBy','团队负责人'),
  edge('case','沟通办法','caseExample','红杉案例'),
  edge('ref','红杉案例','casePolicy','约定指引'),
  edge('focus','红杉案例','disputeFocus','目标口径'),
  edge('fact','沟通办法','verifyFact','调整日期'),
  edge('record','沟通办法','retainEvidence','沟通纪要'),
  edge('check','排班核对','governedBy','出勤指引'),
  edge('attendance','出勤指引','attendanceRecord','原始班次'),
  edge('renew','续签预检','governedBy','合同指引'),
  edge('term','合同指引','contractTerm','已签文本截止日'),
  edge('scoped','旅行指引','requires','出席凭据',{scope:'分部甲'}),
  edge('dated','归档办法','requires','附件清单',{policy:{region:'西区',from:'2026-05-01'}}),
  edge('first','报送办法','requires','原单',{policy:{slot:'receipt'}}),
  edge('second','报送办法','requires','副本',{policy:{slot:'receipt'}}),
  {id:'lexical',title:'差旅支出',content:'核对行程。'},
]
type Choice = PolicyChoice | {field:'范围'; values:string[]}
type Expected = string[] | Choice | {label:string; reason:string}
const ambiguousCode='KNOWLEDGE_AMBIGUOUS'
const ruleConflict='同一互斥组存在同优先级的有效规则冲突。'
const incompleteEvidence='在所选日期和条件下没有完整的有效依据。'
const examples:[question:string,expected:Expected][]=[
  ['目标调整依据什么制度',['entry']],['目标变更适用于谁',['entry','who']],
  ['目标调整要交啥',['entry','doc']],['目标变更有哪些例外',['entry','except']],
  ['目标变更如何办理',['entry','flow']],['沟通办法有哪些步骤',['flow','step']],
  ['沟通办法归谁管',['flow','owner']],['沟通办法有什么脱敏案例',['case']],
  ['红杉案例参考什么制度',['ref']],['红杉案例争议焦点是什么',['focus']],
  ['目标变更要核查哪些事实',['entry','fact']],['目标调整要保留哪些证据',['entry','record']],
  ['排班核对要看哪些考勤记录',['check','attendance']],['续签预检要核对合同期限',['renew','term']],
  ['【范围：分部甲】旅行指引要什么材料',['scoped']],
  ['【日期：2026-05-01】【地区：西区】归档办法要啥材料',['dated']],
  ['因公外出',['lexical']],['陌生词藻',[]],
  ['旅行指引要什么材料',{field:'范围',values:['分部甲']}],
  ['【日期：2026-05-01】归档办法要什么材料',{field:'地区',values:['西区']}],
  ['【日期：2026-04-30】【地区：西区】归档办法要什么材料',{label:'没有完整',reason:incompleteEvidence}],
  ['报送办法要交啥',{label:'冲突',reason:ruleConflict}],
  ['【范围：分部乙】旅行指引要什么材料',{label:'未找到',reason:'未找到该范围的完整依据。'}],
]

type Example = {
  id:string; group:string; question:string; corpus:Source[]; why?:string; forbidden?:string[]
  expected:Expected; orderedPrefix?:number
}

// 先根据各份合成原文确定依据，再用只变一个条件的对照检查检索结果。
const fixedDate='2026-06-01'
const asOf=(question:string,date=fixedDate)=>`【日期：${date}】${question}`

const er=[
  edge('er-ops-bridge','季度目标调整','governedBy','目标沟通指引',{scope:'一线运营'}),
  edge('er-ops-proof','目标沟通指引','requires','目标变更单',{scope:'一线运营'}),
  edge('er-ops-exception','目标沟通指引','excepts','模拟演练',{scope:'一线运营'}),
  edge('er-dev-bridge','季度目标调整','governedBy','目标沟通指引',{scope:'平台研发'}),
  edge('er-dev-proof','目标沟通指引','requires','迭代确认单',{scope:'平台研发'}),
]
const erQuestion='季度目标调整要交什么材料？'
const erOps=asOf('【范围：一线运营】'+erQuestion)

const renewalTerms={region:'西区',company:'雾松服务',slot:'term'}
const renewal=[
  edge('renew-bridge','续签预检','governedBy','续签核对办法'),
  edge('renew-old','续签核对办法','contractTerm','纸质合同截止日',{policy:{...renewalTerms,until:'2026-05-31'}}),
  edge('renew-new','续签核对办法','contractTerm','签署回执截止日',{policy:{...renewalTerms,from:fixedDate}}),
]
const renewalQuestion='这次续签预检，合同到期以哪个期限为准？'
const renewalFilters='【地区：西区】【主体：雾松服务】'

const attendance=[
  edge('time-bridge','月末出勤复核','governedBy','出勤复核指引'),
  edge('time-original','出勤复核指引','attendanceRecord','原始班次',{policy:{slot:'shift',priority:2}}),
  edge('time-adjusted','出勤复核指引','attendanceRecord','审批后的补卡明细'),
  edge('time-exception','出勤复核指引','excepts','服务点停电'),
]
const attendanceConflict=[...attendance,
  edge('time-conflict','出勤复核指引','attendanceRecord','临时排班',{policy:{slot:'shift',priority:2}}),
]
const attendanceQuestion='月末出勤复核要看哪些考勤记录？'

const contrasts:Example[]=[
  {id:'ER-1',group:'目标调整',corpus:er,question:erOps,
    expected:['er-ops-bridge','er-ops-proof'],forbidden:['er-dev-bridge','er-dev-proof','er-ops-exception'],
    why:'一线运营应引目标沟通指引和变更单。当前问题未点名模拟演练。'},
  {id:'ER-2',group:'目标调整',corpus:er,question:asOf('【范围：平台研发】'+erQuestion),
    expected:['er-dev-bridge','er-dev-proof'],forbidden:['er-ops-bridge','er-ops-proof','er-ops-exception'],
    why:'只改适用范围，制度虽同名，整条依据应切换到平台研发及迭代确认单。'},
  {id:'ER-3',group:'目标调整',corpus:er,question:asOf(erQuestion),
    expected:{field:'范围',values:['一线运营','平台研发']},forbidden:er.map(row=>row.id),
    why:'同名制度在两个范围都有完整依据，先请用户选范围。'},
  {id:'ER-4',group:'目标调整',corpus:er,question:asOf('【范围：一线运营】模拟演练时，'+erQuestion),
    expected:['er-ops-bridge','er-ops-proof','er-ops-exception'],forbidden:['er-dev-bridge','er-dev-proof'],
    why:'只增加模拟演练这个条件。原桥接和材料仍要引用，同时保留演练例外供人工核对。'},
  {id:'RENEW-1',group:'续签预检',corpus:renewal,question:asOf(renewalFilters+renewalQuestion,'2026-05-31'),
    expected:['renew-bridge','renew-old'],forbidden:['renew-new'],
    why:'5 月 31 日仍按纸质合同截止日，次日生效的回执条款尚未适用。'},
  {id:'RENEW-2',group:'续签预检',corpus:renewal,question:asOf(renewalFilters+renewalQuestion),
    expected:['renew-bridge','renew-new'],forbidden:['renew-old'],
    why:'只改一天，6 月 1 日起应核对签署回执截止日，预检与制度之间的桥接仍需引用。'},
  {id:'RENEW-3',group:'续签预检',corpus:renewal,question:asOf('【主体：雾松服务】'+renewalQuestion),
    expected:{field:'地区',values:['西区']},forbidden:renewal.map(row=>row.id),
    why:'缺地区，先核对是否为西区。'},
  {id:'RENEW-4',group:'续签预检',corpus:renewal,question:asOf('【地区：西区】'+renewalQuestion),
    expected:{field:'主体',values:['雾松服务']},forbidden:renewal.map(row=>row.id),
    why:'缺法人主体，先核对是否为雾松服务。'},
  {id:'RENEW-5',group:'续签预检',corpus:renewal,question:asOf(renewalFilters.replace('雾松服务','岸柳服务')+renewalQuestion),
    expected:{label:'没有完整',reason:incompleteEvidence},forbidden:renewal.map(row=>row.id),
    why:'只改法人主体。岸柳服务缺少适用原文，已知主体的条款不能补位。'},
  {id:'TIME-1',group:'考勤复核',corpus:attendance,question:asOf(attendanceQuestion),
    expected:['time-bridge','time-original','time-adjusted'],orderedPrefix:1,forbidden:['time-exception'],
    why:'原始班次和已审批补卡明细都是独立依据，加上制度桥接共三段。'},
  {id:'TIME-2',group:'考勤复核',corpus:attendance,question:asOf('服务点停电时，'+attendanceQuestion),
    expected:{label:'匹配到多条制度依据',reason:'匹配到多条制度依据，请补充具体事项或制度名称后再提问。'},forbidden:attendance.map(row=>row.id),
    why:'只增加明确点名的停电例外，共需四段。先缩小问题，不能截掉例外或制度桥接。'},
  {id:'TIME-3',group:'考勤复核',corpus:attendance,question:asOf('服务点停电时，月末出勤复核要看原始班次这份考勤记录吗？'),
    expected:['time-bridge','time-original','time-exception'],forbidden:['time-adjusted'],
    why:'从停电问题聚焦原始班次后，三段足以支持本轮核对。'},
  {id:'TIME-4',group:'考勤复核',corpus:attendanceConflict,question:asOf(attendanceQuestion),
    expected:{label:'冲突',reason:ruleConflict},forbidden:attendanceConflict.map(row=>row.id),
    why:'同一有效互斥组新增同级的临时排班条款，负责人核对冲突前停止取证。'},
]

const cases:Example[]=[
  ...examples.map(([question,expected],i)=>({id:`BASE-${i+1}`,group:'既有回归',question,expected,corpus:rows})),
  ...contrasts,
]

function outcome(value:string|string[]) {
  return typeof value==='string' ? 'clarifications' : value.length ? 'hits' : 'misses'
}

function observe(question:string,corpus:Source[],search:typeof relevant) {
  try { return {actual:search(question,corpus).map(s=>s.id)} }
  catch(error) {
    if (!(error instanceof Problem) || error.status!==409) throw error
    const choice:Choice|undefined=error instanceof ScopeChoice
      ? error.choice ?? (error.scopes && {field:'范围',values:error.scopes})
      : undefined
    return {actual:choice?.values.length ? choice.field : error.message, choice, message:error.message, code:error.code}
  }
}

export function evaluateKnowledge(search=relevant) {
  const failures=[]
  const summary={hits:{passed:0,total:0},clarifications:{passed:0,total:0},misses:{passed:0,total:0},unrelated:{excluded:0,total:0}}
  let passed=0
  for (const sample of cases) for (const order of ['正序','逆序']) {
    const {id,group,question,expected:expectation,corpus,why,forbidden=[],orderedPrefix}=sample
    const {actual,choice,message,code}=observe(question,order==='正序' ? corpus : corpus.toReversed(),search)
    const expected=Array.isArray(expectation) ? expectation : 'field' in expectation ? expectation.field : expectation.label
    const expectedCode=typeof expected==='string' ? ambiguousCode : undefined
    const expectedChoice='field' in expectation ? expectation : undefined
    const expectedReason='reason' in expectation ? expectation.reason : undefined
    const expectedIds=Array.isArray(expected) ? expected : []
    const actualIds=Array.isArray(actual) ? actual : []
    const missing=expectedIds.filter(id=>!actualIds.includes(id))
    const unexpected=actualIds.filter(id=>!expectedIds.includes(id))
    const forbiddenHits=actualIds.filter(id=>forbidden.includes(id))
    const issues:string[]=[]
    const next:string[]=[]
    if (outcome(expected)!==outcome(actual)) {
      issues.push('结果类型错误')
      next.push(typeof expected==='string' ? '核对澄清条件和拦截路径' : '核对范围和查询入口')
    }
    if (missing.length) { issues.push('漏引'); next.push('核对缺少的桥接段、条款或例外') }
    if (unexpected.length) { issues.push('错引'); next.push('核对多出的依据及其版本、适用条件') }
    if (Array.isArray(expected) && Array.isArray(actual) && !missing.length && !unexpected.length &&
        (expectedIds.length!==actualIds.length || expectedIds.slice(0,orderedPrefix).some((id,i)=>id!==actualIds[i]))) {
      issues.push('引用顺序错误'); next.push('核对桥接和结论的呈现顺序')
    }
    if (expectedCode && typeof actual==='string') {
      if (code!==expectedCode) {
        issues.push('澄清错误码错误')
        next.push('核对检索拦截路径与返回的错误码')
      } else if (expectedChoice) {
        if (choice?.field!==expectedChoice.field) {
          issues.push('追问错误')
          next.push(`核对追问字段是否为「${expectedChoice.field}」`)
        } else if (JSON.stringify(choice.values.toSorted())!==JSON.stringify(expectedChoice.values.toSorted())) {
          issues.push('追问错误')
          next.push(`核对「${expectedChoice.field}」候选及各候选的原文适用条件`)
        }
      } else if (expectedReason && (choice?.values.length || !message?.startsWith(expectedReason))) {
        issues.push('暂停原因错误')
        next.push('按预期暂停原因核对适用条款与检索拦截路径')
      }
    }
    const count=summary[outcome(expected)]
    count.total++
    if (!issues.length) {
      count.passed++
      passed++
    } else {
      const sourceText=Object.fromEntries(corpus.filter(s=>missing.includes(s.id) || unexpected.includes(s.id))
        .map(s=>[s.id,s.content]))
      failures.push({id,group,order,question,expected,actual,issues,missing,unexpected,forbiddenHits,orderedPrefix,
        sourceText,expectedCode,actualCode:code,expectedChoice,actualChoice:choice,expectedReason,message,why,next})
    }
    summary.unrelated.total+=forbidden.length
    summary.unrelated.excluded+=forbidden.length-new Set(forbiddenHits).size
  }
  return {questions:cases.length,orders:2,passed,failures,fixedDate,summary}
}
if(import.meta.main) {
  const report=evaluateKnowledge()
  console.log(JSON.stringify(report,null,2))
  if(report.failures.length) process.exitCode=1
}
