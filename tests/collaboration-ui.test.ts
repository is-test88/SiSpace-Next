import assert from 'node:assert/strict'
import { after, test, type TestContext } from 'node:test'
import { JSDOM } from 'jsdom'
import { createElement } from 'react'
import type { Result, Plaza } from '../collaboration/index.ts'
import type { Workspace } from '../web/api.ts'

const { window } = new JSDOM('<!doctype html><html lang="zh-CN"><body></body></html>', {pretendToBeVisual:true})
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement })
const { act, cleanup, fireEvent, render, within } = await import('@testing-library/react')
const { CollaborationPage } = await import('../web/collaboration.tsx')
const { initialize, clearSession } = await import('../web/api.ts')
after(() => window.close())

const first = {id:'a',name:'制度顾问',instructions:'仅供管理者'}
const second = {id:'b',name:'请假助手',instructions:''}
const offered = {id:'list',employeeId:'c',owner:'lin',name:'考勤专员',note:'假期考勤',available:false}
const firstRun = {id:'batch',createdAt:Date.UTC(2026,0,2,0)}
const secondRun = {id:'other',createdAt:Date.UTC(2026,0,1,0)}
type Network = {
  teams?: (url:string,body?:string)=>Response | Promise<Response>
  runs?: Plaza['runs']
  employees?: () => Workspace['employees']
  read?: (url: string, result: Result) => Response | Promise<Response>
  submit?: (result: Result) => Response | Promise<Response>
}
async function open(t: TestContext, network: Network = {}) {
  const state: Plaza = {listings:[offered],requests:[],runs:network.runs ?? []}
  const calls: {path:string;body:Record<string,unknown>}[] = []
  const reads: string[] = []
  const gets: string[] = []
  const answer: Result = {id:'batch',answers:[
    {employeeId:'b',lead:true,status:'ready',text:'独立意见一',question:'已提交问题',sources:['资料一']},
    {employeeId:'a',lead:false,status:'ready',text:'独立意见二',question:'另一项问题',sources:[]},
    {status:'review'},
  ]}
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/session') return Response.json({name:'张',userId:'zhang',mode:'offline',csrf:'token',auth:'team'})
    assert.equal(new Headers(init.headers).get('x-csrf-token'),'token')
    if (init.method === 'GET') {
      assert.equal(init.cache,'no-store')
      gets.push(url)
    }
    if (url === '/api/employees') return Response.json(network.employees?.() ?? [first,second])
    if (url === '/api/conversations') return Response.json([])
    if (url === '/api/collaboration') return Response.json(state)
    if (network.teams && url.startsWith('/api/collaboration/')) return network.teams(url,init.body as string)
    if (url.startsWith('/api/collaboration/runs/') || url.startsWith('/api/collaboration/requests/')) {
      assert.equal(init.method,'GET')
      assert.equal(init.body,undefined)
      reads.push(url)
      return network.read?.(url, answer) ?? Response.json(answer)
    }
    assert.equal(init.method,'POST')
    const body = JSON.parse(String(init.body))
    calls.push({path:url,body})
    if (url === '/api/collaboration/apply') state.listings[0] = {...offered,requested:'req'}
    if (url === '/api/collaboration/cancel') state.listings[0] = offered
    if (url === '/api/collaboration/run') {
      state.runs = [firstRun]
      return network.submit?.(answer) ?? Response.json(answer)
    }
    return Response.json({ok:true})
  })
  const data = await initialize()
  const ui = render(createElement(CollaborationPage,{data,refresh:()=>{}}))
  t.after(() => { cleanup(); clearSession() })
  const click = (name: string) => fireEvent.click(ui.getByRole('button',{name}))
  const change = (label:string,value:string) => fireEvent.change(ui.getByLabelText(label),{target:{value}})
  await ui.findByText('考勤专员')
  return {ui,click,change,calls,answer,reads,gets,state,data,
    review: () => within(ui.getByRole('region',{name:'本次协作结果'}))}
}

test('广场搜索和申请、撤回，员工发布只提交显式公开字段',async t => {
  const {ui,click,change,calls} = await open(t)
  change('搜索广场','不存在')
  assert.equal(ui.queryByText('考勤专员'),null)
  change('搜索广场','假期')
  click('申请咨询')
  await ui.findByText('已申请')
  click('撤回申请')
  await ui.findByText('申请咨询')
  click('发布与审批')
  change('公开简介','可以核对休假规则')
  click('确认发布')
  await ui.findByText('已发布到组织广场。')
  assert.deepEqual(calls,[
    {path:'/api/collaboration/apply',body:{listingId:'list'}},
    {path:'/api/collaboration/cancel',body:{requestId:'req'}},
    {path:'/api/collaboration/publish',body:{employeeId:'a',note:'可以核对休假规则'}},
  ])
  assert.doesNotMatch(ui.container.textContent!,/仅供管理者/)
})

test('发起后清空原草稿，显式刷新用 GET，撤回的问题、答复、引用及员工名称从结果消失',async t => {
  const {ui,click,change,calls,answer,reads,review} = await open(t)
  click('组队协作')
  click('制度顾问')
  click('请假助手')
  change('牵头 · 制度顾问','核对规则')
  click('设为牵头')
  change('牵头 · 请假助手','提醒材料')
  change('共同问题','年假怎么办理')
  click('发起协作')
  await ui.findByText('独立意见一')
  await ui.findByText('核对结果')
  const summary = review().getByText(/牵头 · 请假助手 · 已答复/)
  assert.equal(summary.closest('details')?.open,false)
  fireEvent.click(summary)
  assert.equal(summary.closest('details')?.open,true)
  assert.ok(review().getByText('资料一'))
  assert.equal((ui.getByLabelText('共同问题') as HTMLTextAreaElement).value,'')
  assert.deepEqual(calls[0].body.members,[{employeeId:'b',focus:'提醒材料'},{employeeId:'a',focus:'核对规则'}])
  assert.equal(calls[0].body.text,'年假怎么办理')
  assert.equal(typeof calls[0].body.requestId,'string')
  answer.answers = [answer.answers[1],{status:'waiting'},{status:'review'},{status:'failed'},{status:'hidden'}]
  click('刷新本次结果')
  assert.equal(ui.queryByText('独立意见一'),null)
  await ui.findByText(/有不可见的分项/)
  assert.ok(review().getByText(/正在处理/))
  assert.ok(review().getByText(/待核对/))
  assert.ok(review().getByText(/未完成/))
  assert.ok(review().getByText(/协作 · 制度顾问 · 已答复/))
  assert.doesNotMatch(ui.getByRole('region',{name:'本次协作结果'}).textContent!,
    /独立意见一|已提交问题|资料一|请假助手|\d+\/\d+/)
  assert.deepEqual(reads,Array(2).fill('/api/collaboration/runs/batch'))
  assert.equal(calls.length,1)
})

test('切换记录和断网会清空旧内容，迟到的响应不能恢复它，失败后只读重试',async t => {
  const late = Promise.withResolvers<Response>()
  const recent: Result = {id:'other',answers:[{status:'ready',lead:true,employeeId:'a',
    question:'另一条记录的问题',text:'另一条记录的答复',sources:[]}]}
  let disconnected = false
  const {ui,click,calls,reads} = await open(t,{
    runs:[firstRun,secondRun],
    read: url => {
      if (url.endsWith('/batch')) return late.promise
      if (disconnected) throw new TypeError('网络中断')
      return Response.json(recent)
    },
  })
  click('组队协作')
  const [oldRecord,newRecord] = ui.getAllByRole('button',{name:/^核对 .* 的结果$/})
  fireEvent.click(oldRecord)
  fireEvent.click(newRecord)
  await ui.findByText('另一条记录的答复')
  await act(() => late.resolve(Response.json({id:'batch',answers:[{
    status:'ready',employeeId:'b',lead:true,question:'旧问题',text:'晚到的旧答复',sources:['旧引用'],
  }]})))
  assert.doesNotMatch(ui.container.textContent!,/旧问题|旧答复|旧引用/)
  disconnected = true
  act(() => { window.dispatchEvent(new window.Event('offline')) })
  assert.equal(ui.queryByText('另一条记录的答复'),null)
  click('刷新本次结果')
  await ui.findByRole('alert')
  assert.equal(ui.queryByText('另一条记录的答复'),null)
  disconnected = false
  click('刷新本次结果')
  await ui.findByText('另一条记录的答复')
  assert.equal(calls.length,0)
  assert.deepEqual(reads.map(url => url.split('/').at(-1)),['batch','other','other','other'])
})

test('发起回执中断后按原请求标识查询，不再次提交问题', async t => {
  t.mock.method(globalThis.crypto,'randomUUID',() => { throw new Error('内网 HTTP 不提供 randomUUID') })
  const {ui,click,change,calls,reads} = await open(t,{
    submit: () => { throw new TypeError('网络中断') },
  })
  click('组队协作')
  click('制度顾问')
  click('请假助手')
  change('共同问题','合成的共同问题')
  click('发起协作')
  await ui.findByRole('alert')
  assert.equal((ui.getByLabelText('共同问题') as HTMLTextAreaElement).value,'')
  click('刷新本次结果')
  await ui.findByText('独立意见一')
  assert.equal(calls.length,1)
  assert.match(String(calls[0].body.requestId),/^[a-f0-9]{32}$/)
  assert.deepEqual(reads,['/api/collaboration/requests/' + calls[0].body.requestId])
})

function completed(id = firstRun.id, members = ['b','a']): Result {
  return {id,answers:members.map((employeeId,position) => ({
    employeeId,lead:position === 0,status:'ready',question:'历史问题。旧分工',text:'历史答复',sources:['历史资料'],
  }))}
}

async function reviewTeam(t: TestContext, network: Network = {}) {
  const page = await open(t,{runs:[firstRun],read:() => Response.json(completed()),...network})
  page.click('组队协作')
  fireEvent.click(page.ui.getAllByRole('button',{name:/^核对 .* 的结果$/})[0])
  await page.ui.findByText('本次结果已更新。')
  return page
}

test('复用四人成员只保留顺序，重新提问并确认，修改即撤销确认，双击和断线不重发', async t => {
  const employees = [first,second,{id:'c',name:'考勤专员',instructions:''},{id:'d',name:'审核助手',instructions:''}]
  const complete = completed(firstRun.id,['b','a','d','c'])
  const {ui,click,change,calls,gets,reads} = await reviewTeam(t,{
    employees:() => employees,
    read:url => Response.json(url.includes('/requests/') ? completed('new') : complete),
    submit:() => { throw new TypeError('回执中断') },
  })
  const expected = ['/api/employees','/api/collaboration','/api/collaboration/runs/batch']
  const disabled = (name: string) => (ui.getByRole('button',{name}) as HTMLButtonElement).disabled
  change('共同问题','编辑中的草稿')
  assert.ok(disabled('复用成员'))
  click('清空本次草稿')
  click('复用成员')
  await ui.findByText(/已带入成员/)
  assert.deepEqual(gets.slice(-3),expected)
  assert.doesNotMatch(ui.container.textContent!,/历史问题|历史答复|历史资料|旧分工/)
  for (const label of ['共同问题','牵头 · 请假助手','协作 · 制度顾问','协作 · 审核助手','协作 · 考勤专员']) {
    assert.equal((ui.getByLabelText(label) as HTMLInputElement).value,'')
  }
  const box = ui.getByRole('checkbox') as HTMLInputElement
  assert.ok(box.disabled && disabled('发起协作'))
  change('共同问题','新问题')
  assert.ok(disabled('发起协作'))
  fireEvent.click(box)
  change('协作 · 审核助手','新分工')
  assert.ok(!box.checked && disabled('发起协作'))
  fireEvent.click(box)
  change('共同问题','修订问题')
  assert.ok(!box.checked && disabled('发起协作'))
  fireEvent.click(box)
  fireEvent.click(ui.getAllByRole('button',{name:'设为牵头'})[0])
  assert.ok(!box.checked && disabled('发起协作'))
  fireEvent.click(box)
  assert.equal(calls.length,0)
  const before = gets.length
  click('发起协作')
  click('发起协作')
  await ui.findByRole('alert')
  assert.deepEqual(gets.slice(before,before+3),expected)
  assert.equal(calls.length,1)
  const key = String(calls[0].body.requestId)
  assert.match(key,/^[a-f0-9]{32}$/)
  assert.deepEqual(calls[0],{path:'/api/collaboration/run',body:{
    requestId:key,text:'修订问题',members:[
      {employeeId:'a',focus:''},{employeeId:'b',focus:''},{employeeId:'d',focus:'新分工'},{employeeId:'c',focus:''},
    ],
  }})
  click('刷新本次结果')
  await ui.findByText('本次结果已更新。')
  assert.equal(reads.at(-1),'/api/collaboration/requests/' + key)
  assert.equal(calls.length,1)
})

test('未完成、不可见、重复成员、人数不符和牵头顺序异常的结果不提供成员复用', async t => {
  const current = completed()
  const {ui,click,calls} = await reviewTeam(t,{read:() => Response.json(current)})
  ui.getByRole('button',{name:'复用成员'})
  for (const status of ['waiting','failed','review','hidden'] as const) {
    current.answers = [...completed().answers,{status}]
    click('刷新本次结果')
    await ui.findByText('本次结果已更新。')
    assert.equal(ui.queryByRole('button',{name:'复用成员'}),null)
  }
  for (const entries of [completed('batch',['a']).answers,completed('batch',['a','a']).answers,
    completed('batch',['a','b','c','d','e']).answers,completed().answers.reverse()]) {
    current.answers = entries
    click('刷新本次结果')
    await ui.findByText('本次结果已更新。')
    assert.equal(ui.queryByRole('button',{name:'复用成员'}),null)
  }
  assert.equal(calls.length,0)
})

for (const failure of ['员工撤权','资料撤回','记录已移出','记录错误','原成员变化','读取失败']) {
  test('复用前实时核对，' + failure + '时不带入任何成员或旧内容',async t => {
    let result = completed()
    let employees = [first,second]
    let unavailable = false
    const {ui,click,state,calls} = await reviewTeam(t,{
      employees:() => employees,read:() => unavailable ? new Response(null,{status:404}) : Response.json(result),
    })
    if (failure === '员工撤权') employees = [first]
    if (failure === '资料撤回') result.answers[1] = {status:'hidden'}
    if (failure === '记录已移出') state.runs = []
    if (failure === '记录错误') result = completed('other')
    if (failure === '原成员变化') result = completed('batch',['a','b'])
    if (failure === '读取失败') unavailable = true
    click('复用成员')
    await ui.findByText(/无法核对完整记录/)
    assert.equal(ui.queryByLabelText(/^牵头 ·/),null)
    assert.doesNotMatch(ui.container.textContent!,/历史问题|历史答复|历史资料|旧分工/)
    assert.equal(calls.length,0)
  })
}

test('复用后到提交前权限变化，拒绝发起并清空新草稿', async t => {
  let people = [first,second]
  const {ui,click,change,calls} = await reviewTeam(t,{employees:() => people})
  click('复用成员')
  await ui.findByText(/已带入成员/)
  change('共同问题','新的个人问题')
  change('牵头 · 请假助手','本次新分工')
  fireEvent.click(ui.getByRole('checkbox'))
  people = [first]
  click('发起协作')
  await ui.findByText(/无法核对完整记录/)
  assert.equal((ui.getByLabelText('共同问题') as HTMLTextAreaElement).value,'')
  assert.equal(ui.queryByLabelText(/^牵头 ·/),null)
  assert.equal(ui.queryByRole('checkbox'),null)
  assert.equal(calls.length,0)
})

test('切换协作记录或断网不会恢复晚到的复用草稿', async t => {
  const firstCheck = Promise.withResolvers<Response>()
  let i = 0
  const {ui,click,change,calls} = await reviewTeam(t,{
    runs:[firstRun,secondRun],
    read:url => ++i === 2 ? firstCheck.promise : Response.json(completed(url.split('/').at(-1))),
  })
  click('复用成员')
  fireEvent.click(ui.getAllByRole('button',{name:/^核对 .* 的结果$/})[1])
  await ui.findByText('本次结果已更新。')
  await act(() => firstCheck.resolve(Response.json(completed())))
  assert.equal(ui.queryByLabelText(/^牵头 ·/),null)
  click('复用成员')
  await ui.findByText(/已带入成员/)
  change('共同问题','断网前填写')
  act(() => window.dispatchEvent(new window.Event('offline')))
  assert.equal((ui.getByLabelText('共同问题') as HTMLTextAreaElement).value,'')
  assert.equal(ui.queryByLabelText(/^牵头 ·/),null)
  assert.equal(calls.length,0)
})

test('切换账号后，先前账号的确认核验迟到也不得提交或重建草稿', async t => {
  const late = Promise.withResolvers<Response>()
  let reads = 0
  const {ui,click,change,calls,data} = await reviewTeam(t,{
    read:() => ++reads === 3 ? late.promise : Response.json(completed()),
  })
  click('复用成员')
  await ui.findByText(/已带入成员/)
  change('共同问题','新问题')
  fireEvent.click(ui.getByRole('checkbox'))
  click('发起协作')
  assert.equal(reads,3)
  const next = {...data,session:{...data.session,userId:'other'}}
  ui.rerender(createElement(CollaborationPage,{data:next,refresh:()=>{}}))
  await ui.findByText('考勤专员')
  await act(() => late.resolve(Response.json(completed())))
  click('组队协作')
  assert.equal(ui.queryByLabelText(/^牵头 ·/),null)
  assert.equal(ui.queryByRole('region',{name:'本次协作结果'}),null)
  assert.equal((ui.getByLabelText('共同问题') as HTMLTextAreaElement).value,'')
  assert.equal(calls.length,0)
})

test('按标识逐项展示同名员工，重复待核不合并，刷新失权后只保留匿名提示', async t => {
  const current: Result = {id:firstRun.id, answers:[
    {employeeId:'b',lead:true,status:'review'}, {employeeId:'a',lead:false,status:'review'},
  ]}
  const {ui,click,review,calls,reads} = await reviewTeam(t,{
    employees:() => [first,{...second,name:first.name}],read:() => Response.json(current),
  })
  const region = ui.getByRole('region',{name:'本次协作结果'})
  assert.match(region.textContent!,/牵头 · 制度顾问（b） · 待核对.*协作 · 制度顾问（a） · 待核对/)
  assert.equal(review().getAllByText(/请勿重发/).length,2)
  assert.equal(review().queryByRole('button',{name:'复用成员'}),null)
  for (const status of ['waiting','failed','review'] as const) {
    current.answers = [...completed().answers,{employeeId:'missing',lead:false,status}]
    click('刷新本次结果')
    await ui.findByText('本次结果已更新。')
    assert.doesNotMatch(region.textContent!,/missing|复用成员$/)
    assert.equal(review().queryByRole('button',{name:'复用成员'}),null)
  }
  current.answers = [{status:'review'}]
  click('刷新本次结果')
  await ui.findByText('本次结果已更新。')
  assert.doesNotMatch(region.textContent!,/制度顾问|历史问题|历史答复/)
  assert.deepEqual(reads,Array(5).fill('/api/collaboration/runs/batch'))
  assert.equal(calls.length,0)
})

test('团队预览改题失效，确认后断线仅按原键核对，不复用旧内容',async t=>{
  const team={id:'one',name:'咨询组',version:1}
  let key=''
  let sent=0
  const {ui,click,change}=await open(t,{teams:(url,body)=>{
    if(url.endsWith('/teams'))return Response.json([team])
    if(url.endsWith('/team-runs'))return Response.json([])
    if(url.endsWith('/teams/one'))return Response.json({...team,unavailable:0,lostLead:false,
      members:[{employeeId:'a',focus:'合成分工'},{employeeId:'b',focus:''}]})
    if(url.endsWith('/preview') && JSON.parse(body!).text==='更正，7 户')return correctionError()
    if(url.endsWith('/preview'))return token()
    if(url.endsWith('/team-run')){
      key=JSON.parse(body!).requestId
      sent++
      throw Error('断线')
    }
    assert.ok(key && url.endsWith('/team-requests/'+key))
    assert.equal(body,undefined)
    return hiddenRun()
  }})
  click('组队协作')
  click('我的团队')
  await ui.findByText('咨询组 · v1')
  click('咨询组 · v1')
  await ui.findByText('合成分工')
  change('共同问题','第一题')
  click('预览本次咨询')
  await ui.findByText('确认发给 2 人')
  change('共同问题','更正，7 户')
  click('预览本次咨询')
  await ui.findByText('请说明要更正哪一项。')
  assert.ok(document.activeElement===ui.getByLabelText('共同问题'))
  assert.ok(ui.getByDisplayValue('更正，7 户'))
  assert.ok(ui.getByText('合成分工'))
  assert.equal(ui.queryByText('确认发给 2 人'),null)
  change('共同问题','第二题')
  assert.equal(ui.queryByText('确认发给 2 人'),null)
  assert.equal(sent,0)
  click('预览本次咨询')
  await ui.findByText('确认发给 2 人')
  click('确认发给 2 人')
  await ui.findByText('刷新团队')
  assert.equal(ui.queryByText('合成分工'),null)
  click('核对原请求')
  await ui.findByText('本次团队结果')
  assert.equal(sent,1)
})

const correctionError=()=>Response.json({error:{code:'COLLABORATION_CORRECTION',message:'请说明要更正哪一项。'}},{status:400})

test('按次登记前更正错误保留分工和问题，聚焦后可直接修正',async t=>{
  const {ui,click,change,calls,reads}=await open(t,{submit:answer=>calls.length===1?correctionError():Response.json(answer)})
  click('组队协作')
  click('制度顾问')
  click('请假助手')
  change('牵头 · 制度顾问','是否核对 2 份')
  change('共同问题','更正，7 户')
  click('发起协作')
  await ui.findByText('请说明要更正哪一项。')
  assert.ok(document.activeElement===ui.getByLabelText('共同问题'))
  assert.ok(ui.getByDisplayValue('更正，7 户'))
  assert.ok(ui.getByDisplayValue('是否核对 2 份'))
  assert.equal(ui.queryByText('刷新本次结果'),null)
  assert.deepEqual(reads,[])
  change('共同问题','更正，客户转出 7 户')
  assert.equal(ui.queryByText('请说明要更正哪一项。'),null)
  click('发起协作')
  await ui.findByText('独立意见一')
  assert.equal(calls.length,2)
  assert.notEqual(calls[0].body.requestId,calls[1].body.requestId)
})

test('离开按次协作后迟到的更正错误不能恢复输入',async t=>{
  const pending=Promise.withResolvers<Response>()
  const {ui,click,change}=await open(t,{submit:()=>pending.promise})
  click('组队协作')
  click('制度顾问')
  click('请假助手')
  change('共同问题','更正，7 户')
  click('发起协作')
  click('员工广场')
  await act(async()=>pending.resolve(correctionError()))
  click('组队协作')
  assert.equal(ui.queryByDisplayValue('更正，7 户'),null)
  assert.equal(ui.queryByText('请说明要更正哪一项。'),null)
})

test('复用成员更正被拒后须重新确认，刷新期间迟到的错误不能恢复草稿',async t=>{
  const pending=Promise.withResolvers<Response>()
  let attempts=0
  const {ui,click,change}=await reviewTeam(t,{submit:()=>++attempts===1?correctionError():pending.promise})
  click('复用成员')
  await ui.findByText(/已带入成员/)
  change('共同问题','更正，7 户')
  fireEvent.click(ui.getByRole('checkbox'))
  click('发起协作')
  await ui.findByText('请说明要更正哪一项。')
  assert.equal((ui.getByRole('checkbox') as HTMLInputElement).checked,false)
  fireEvent.click(ui.getByRole('checkbox'))
  click('发起协作')
  await ui.findByText(/正在发起协作/)
  click('刷新')
  await act(async()=>pending.resolve(correctionError()))
  assert.equal(ui.queryByDisplayValue('更正，7 户'),null)
  assert.equal(ui.queryByText('请说明要更正哪一项。'),null)
})

const savedTeam={id:'one',name:'咨询组',version:1,unavailable:0,lostLead:false,
  members:[{employeeId:'a',focus:'合成分工'},{employeeId:'b',focus:''}]}
async function manage(t:TestContext,write:()=>Response|Promise<Response>,initial=savedTeam){
  const writes:{requestId:string;id?:string;version?:number}[]=[]
  const checks:string[]=[]
  const api={
    list:():Response|Promise<Response>=>Response.json([initial]),
    detail:():Response|Promise<Response>=>Response.json(initial),
    receipt:():Response|Promise<Response>=>Response.json({}),
  }
  const page=await open(t,{teams:(url,body)=>{
    if(body){writes.push(JSON.parse(body));return write()}
    if(url.endsWith('/teams'))return api.list()
    if(url.endsWith('/team-runs'))return Response.json([])
    if(url.includes('/operations/')){checks.push(url);return api.receipt()}
    if(url.includes('/teams/'))return api.detail()
    throw Error('意外路径 '+url)
  }})
  const {ui,click,change}=page
  click('组队协作')
  click('我的团队')
  await ui.findByText('咨询组 · v1')
  click('咨询组 · v1')
  await ui.findByText('合成分工')
  function stop(){click('解散团队');click('确认解散')}
  function create(name='新名称',focus=''){
    click('新建团队')
    change('团队名称',name)
    click('制度顾问')
    click('请假助手')
    if(focus)change('牵头 · 制度顾问',focus)
    click('核对团队配置')
    click('确认保存团队')
  }
  return {...page,writes,checks,api,stop,create}
}

test('空解散回执不报成功，未决期间仅手动原键 GET',async t=>{
  const {ui,stop,writes,checks,click,api}=await manage(t,()=>Response.json({}))
  stop(); await act(async()=>{})
  assert.doesNotMatch(ui.container.textContent!,/团队已解散/)
  const key=writes[0].requestId
  assert.ok(ui.container.textContent!.includes(key))
  assert.deepEqual(checks,[])
  for(const value of [{},{id:'other',version:2},{id:'one',version:3},{id:'one',version:'2'},404,409,403]){
    api.receipt=()=>typeof value==='number'?Response.json({},{status:value}):Response.json(value)
    await act(async()=>click('核对原请求'))
    assert.ok(ui.container.textContent!.includes(key))
    assert.doesNotMatch(ui.container.textContent!,/已核实|已解散|合成分工/)
    assert.equal(checks.at(-1),'/api/collaboration/operations/'+key)
  }
  assert.equal(writes.length,1)
})

test('解散挂起解除等待，迟到结果不得覆盖原键核对',async t=>{
  const late=Promise.withResolvers<Response>()
  const {ui,stop,click,api,writes}=await manage(t,()=>late.promise)
  t.mock.timers.enable({apis:['setTimeout']})
  stop()
  await act(async()=>t.mock.timers.tick(15000))
  assert.equal(ui.container.querySelector('fieldset')!.disabled,false)
  api.receipt=()=>Response.json({id:'one',version:2})
  api.list=()=>Response.json([])
  await act(async()=>click('核对原请求'))
  assert.match(ui.container.textContent!,/已解散/)
  await act(async()=>late.resolve(Response.json({})))
  assert.equal(ui.queryByText('核对原请求'),null)
  assert.equal(writes.length,1)
})

test('修改操作仅认同编号下一版，核对时当前已更新则不打开新分工',async t=>{
  const {ui,click,change,api,writes,checks}=await manage(t,()=>Response.json({id:'other',version:2}))
  click('修改团队')
  change('团队名称','新名称')
  click('核对团队配置')
  click('确认保存团队')
  await ui.findByText('核对原请求')
  await act(async()=>click('刷新团队'))
  click('咨询组 · v1')
  await ui.findByText('合成分工')
  for(const name of ['修改团队','解散团队','新建团队']){
    assert.ok(ui.getByRole('button',{name}).matches(':disabled'))
    click(name)
  }
  const latest={...savedTeam,name:'后来名称',version:3}
  api.list=()=>Response.json([latest])
  api.detail=()=>Response.json(latest)
  api.receipt=()=>Response.json({id:'one',version:2})
  await act(async()=>click('核对原请求'))
  assert.match(ui.container.textContent!,/操作版本 v2.*当前团队为 v3/)
  assert.doesNotMatch(ui.container.textContent!,/合成分工|核对原请求/)
  assert.equal(writes.length,1)
  assert.deepEqual(checks,['/api/collaboration/operations/'+writes[0].requestId])
})

test('新建须有合法新编号及 v1，原键确认后只打开同版同名详情',async t=>{
  const {ui,click,create,api,writes,checks}=await manage(t,()=>Response.json({id:'../wrong',version:1}))
  create(' 新名称 ',' 合成分工 ')
  await ui.findByText(/尚未取得/)
  assert.deepEqual(checks,[])
  const id=crypto.randomUUID()
  api.receipt=()=>Response.json({id,version:2})
  await act(async()=>click('核对原请求'))
  assert.ok(ui.container.textContent!.includes(writes[0].requestId))
  const created={...savedTeam,name:'新名称',id}
  api.list=()=>Response.json([created])
  api.detail=()=>Response.json(created)
  api.receipt=()=>Response.json({id,version:1})
  await act(async()=>click('核对原请求'))
  assert.match(ui.container.textContent!,/已保存团队。操作版本 v1/)
  assert.ok(ui.getByText('合成分工'))
  assert.equal(writes.length,1)
  assert.equal(writes[0].id,undefined)
})

for(const problem of ['列表失败','同版异名','详情失权','详情挂起']){
  test('修改已确认，'+problem+'不恢复旧内容或要求重交',async t=>{
    const {ui,click,change,api,writes}=await manage(t,()=>Response.json({id:'one',version:2}))
    const updated={...savedTeam,name:'新名称',version:2}
    api.list=()=>problem==='列表失败'?Response.json({},{status:500}):Response.json([updated])
    api.detail=()=>problem==='详情失权'?Response.json({},{status:403}):
      problem==='详情挂起'?new Promise<Response>(()=>{}):Response.json({...updated,name:'不匹配'})
    click('修改团队')
    change('团队名称','新名称')
    click('核对团队配置')
    t.mock.timers.enable({apis:['setTimeout']})
    await act(async()=>click('确认保存团队'))
    await act(async()=>t.mock.timers.tick(10000))
    assert.match(ui.container.textContent!,/已保存团队。操作版本 v2/)
    assert.match(ui.container.textContent!,problem==='详情失权'?/无权查看/:/未能核实/)
    assert.doesNotMatch(ui.container.textContent!,/合成分工|不匹配|核对原请求/)
    assert.equal(writes.length,1)
  })
}

test('切换页签和挂起核对保留编号，离页和失权后迟到响应无法恢复内容',async t=>{
  const write=Promise.withResolvers<Response>()
  const lookup=Promise.withResolvers<Response>()
  const {ui,stop,click,api,writes,checks}=await manage(t,()=>write.promise)
  stop()
  click('按次协作')
  await act(async()=>click('我的团队'))
  await act(async()=>write.resolve(Response.json({id:'one',version:2})))
  assert.equal(checks.length,0)
  const key=writes[0].requestId
  assert.ok(ui.container.textContent!.includes(key))
  api.receipt=()=>lookup.promise
  t.mock.timers.enable({apis:['setTimeout']})
  click('核对原请求')
  await act(async()=>t.mock.timers.tick(10000))
  api.receipt=()=>Response.json({},{status:403})
  await act(async()=>click('核对原请求'))
  await act(async()=>lookup.resolve(Response.json({id:'one',version:2})))
  assert.ok(ui.container.textContent!.includes(key))
  assert.match(ui.container.textContent!,/无权核对/)
  assert.doesNotMatch(ui.container.textContent!,/已解散|合成分工|咨询组/)
  assert.deepEqual(checks,Array(2).fill('/api/collaboration/operations/'+key))
  assert.equal(writes.length,1)
})

test('明确的写入版本冲突允许重新选取，不与查账冲突混淆',async t=>{
  const {ui,stop,click,writes,checks}=await manage(t,()=>Response.json(
    {error:{code:'COLLABORATION_CHANGED',message:'状态已变化'}},{status:409}))
  stop()
  await ui.findByText(/本次操作被拒绝/)
  assert.equal(ui.queryByText('核对原请求'),null)
  await act(async()=>click('刷新团队'))
  assert.ok(ui.getByText('咨询组 · v1'))
  assert.equal(writes.length,1)
  assert.deepEqual(checks,[])
})

test('离线保留待核编号，切换账号后清除编号并丢弃迟到的核对',async t=>{
  const late=Promise.withResolvers<Response>()
  const {ui,stop,click,api,writes,data}=await manage(t,()=>Response.json({}))
  stop()
  await ui.findByText(/尚未取得/)
  act(()=>window.dispatchEvent(new window.Event('offline')))
  assert.ok(ui.container.textContent!.includes(writes[0].requestId))
  api.receipt=()=>late.promise
  click('核对原请求')
  const next={...data,session:{...data.session,userId:'other'}}
  ui.rerender(createElement(CollaborationPage,{data:next,refresh:()=>{}}))
  await ui.findByText('考勤专员')
  click('组队协作')
  await act(async()=>click('我的团队'))
  await act(async()=>late.resolve(Response.json({id:'one',version:2})))
  assert.ok(!ui.container.textContent!.includes(writes[0].requestId))
  assert.doesNotMatch(ui.container.textContent!,/已解散|核对原请求/)
  assert.equal(writes.length,1)
})

test('解散已确认但列表挂起，刷新超时后只提示刷新，不再要求核对写入',async t=>{
  const {ui,stop,api,writes,checks}=await manage(t,()=>Response.json({id:'one',version:2}))
  api.list=()=>new Promise<Response>(()=>{})
  t.mock.timers.enable({apis:['setTimeout']})
  stop()
  await act(async()=>{})
  assert.match(ui.container.textContent!,/已解散.*正在刷新/)
  await act(async()=>t.mock.timers.tick(10000))
  assert.match(ui.container.textContent!,/已解散.*未能核实/)
  assert.doesNotMatch(ui.container.textContent!,/核对原请求|合成分工/)
  assert.ok(!ui.getByText('刷新团队').matches(':disabled'))
  assert.equal(writes.length,1)
  assert.deepEqual(checks,[])
})

test('同名旧组即使配置相同也不能证明新建，刷新后仍按提交前集合核对',async t=>{
  const old={...savedTeam,id:crypto.randomUUID()}
  const fresh={...old,id:crypto.randomUUID()}
  const {ui,create,click,api,writes,checks}=await manage(t,()=>Response.json({id:old.id,version:1}),old)
  api.receipt=()=>Response.json({id:old.id,version:1})
  create(old.name,'合成分工')
  await act(async()=>{})
  assert.deepEqual(checks,[])
  assert.doesNotMatch(ui.container.textContent!,/已保存团队|合成分工/)
  api.list=()=>Response.json([fresh])
  await act(async()=>click('刷新团队'))
  await act(async()=>click('核对原请求'))
  assert.ok(ui.container.textContent!.includes(writes[0].requestId))
  assert.doesNotMatch(ui.container.textContent!,/已保存团队|合成分工/)
  api.detail=()=>Response.json(fresh)
  api.receipt=()=>Response.json({id:fresh.id,version:1})
  await act(async()=>click('核对原请求'))
  assert.ok(ui.getByText('合成分工'))
  assert.match(ui.container.textContent!,/已保存团队/)
  assert.deepEqual(checks,Array(2).fill('/api/collaboration/operations/'+writes[0].requestId))
  assert.equal(writes.length,1)
})

test('合法新建回执必须与本人原键一致，别单和查账冲突不能清键',async t=>{
  const created={...savedTeam,id:crypto.randomUUID(),name:'新名称'}
  const receipt={id:created.id,version:1}
  const {ui,create,click,api,writes,checks}=await manage(t,()=>Response.json(receipt))
  api.list=()=>Response.json([created])
  api.detail=()=>Response.json(created)
  api.receipt=()=>Response.json({id:crypto.randomUUID(),version:1})
  create('新名称','合成分工')
  await act(async()=>{})
  const path='/api/collaboration/operations/'+writes[0].requestId
  assert.deepEqual(checks,[path])
  assert.doesNotMatch(ui.container.textContent!,/已保存团队|合成分工/)
  api.receipt=()=>Response.json({error:{code:'COLLABORATION_CHANGED'}},{status:409})
  await act(async()=>click('核对原请求'))
  assert.ok(ui.container.textContent!.includes(writes[0].requestId))
  api.receipt=()=>Response.json(receipt)
  await act(async()=>click('核对原请求'))
  assert.ok(ui.getByText('合成分工'))
  assert.equal(ui.queryByText('核对原请求'),null)
  assert.deepEqual(checks,[path,path,path])
  assert.equal(writes.length,1)
})

test('新建原键自动比对挂起后可重看，迟到响应不覆盖手动核对',async t=>{
  const late=Promise.withResolvers<Response>()
  const created={...savedTeam,id:crypto.randomUUID()}
  const receipt={id:created.id,version:1}
  const {ui,create,click,api,writes,checks}=await manage(t,()=>Response.json(receipt))
  api.receipt=()=>late.promise
  t.mock.timers.enable({apis:['setTimeout']})
  create(created.name,'合成分工')
  await act(async()=>{})
  assert.equal(checks.length,1)
  await act(async()=>t.mock.timers.tick(10000))
  assert.ok(ui.container.textContent!.includes(writes[0].requestId))
  assert.doesNotMatch(ui.container.textContent!,/已保存团队/)
  api.list=()=>Response.json([created])
  api.detail=()=>Response.json(created)
  await act(async()=>click('按次协作'))
  await act(async()=>click('我的团队'))
  assert.equal(checks.length,1)
  api.receipt=()=>Response.json(receipt)
  await act(async()=>click('核对原请求'))
  await act(async()=>late.resolve(Response.json({})))
  assert.ok(ui.getByText('合成分工'))
  assert.match(ui.container.textContent!,/已保存团队/)
  assert.equal(writes.length,1)
  assert.equal(checks.length,2)
})

test('新建原键一致后刷新失败只提示刷新，不再核对或重写',async t=>{
  const receipt={id:crypto.randomUUID(),version:1}
  const {ui,create,api,writes,checks}=await manage(t,()=>Response.json(receipt))
  api.receipt=()=>Response.json(receipt)
  api.list=()=>Response.json({},{status:500})
  create()
  await act(async()=>{})
  assert.match(ui.container.textContent!,/已保存团队.*未能核实/)
  assert.doesNotMatch(ui.container.textContent!,/核对原请求/)
  assert.deepEqual(checks,['/api/collaboration/operations/'+writes[0].requestId])
  assert.equal(writes.length,1)
})

for(const [reason,members] of [
  ['成员',[{employeeId:'c',focus:''},savedTeam.members[1]]],
  ['顺序',[...savedTeam.members].reverse()],
  ['分工',savedTeam.members],
  ['人数',savedTeam.members.slice(1)],
] as const){
  test('新建回执已确认但同版详情不符，不打开配置 · '+reason,async t=>{
    const created={...savedTeam,id:crypto.randomUUID(),members}
    const receipt={id:created.id,version:1}
    const {ui,create,api,writes,checks}=await manage(t,()=>Response.json(receipt))
    api.receipt=()=>Response.json(receipt)
    api.list=()=>Response.json([created])
    api.detail=()=>Response.json(created)
    create(created.name)
    await act(async()=>{})
    assert.match(ui.container.textContent!,/已保存团队.*未能核实/)
    assert.doesNotMatch(ui.container.textContent!,/合成分工|修改团队|共同问题|核对原请求/)
    assert.equal(writes.length,1)
    assert.equal(checks.length,1)
  })
}

test('新建仅一次写入一次原键 GET，自动核实后打开与提交一致的配置',async t=>{
  const created={...savedTeam,id:crypto.randomUUID()}
  const receipt={id:created.id,version:1}
  const {ui,create,api,writes,checks}=await manage(t,()=>Response.json(receipt))
  api.receipt=()=>Response.json(receipt)
  api.list=()=>Response.json([created])
  api.detail=()=>Response.json(created)
  create(' 咨询组 ',' 合成分工 ')
  await act(async()=>{})
  assert.deepEqual(writes,[{requestId:writes[0].requestId,name:created.name,members:created.members}])
  assert.deepEqual(checks,['/api/collaboration/operations/'+writes[0].requestId])
  assert.ok(ui.getByText('合成分工'))
  assert.doesNotMatch(ui.container.textContent!,/核对原请求|未能核实/)
})

test('新建后的自动核对遇 409 保留候选编号，手动查得别单仍不确认',async t=>{
  const receipt={id:crypto.randomUUID(),version:1}
  const {ui,create,api,writes,click,checks}=await manage(t,()=>Response.json(receipt))
  api.receipt=()=>Response.json({error:{code:'COLLABORATION_CHANGED'}},{status:409})
  create()
  await act(async()=>{})
  assert.ok(ui.container.textContent!.includes(writes[0].requestId))
  api.receipt=()=>Response.json({id:crypto.randomUUID(),version:1})
  await act(async()=>click('核对原请求'))
  assert.ok(ui.container.textContent!.includes(writes[0].requestId))
  assert.doesNotMatch(ui.container.textContent!,/已保存团队|被拒绝/)
  assert.equal(writes.length,1)
  assert.equal(checks.length,2)
})

test('修改后同版仍是原分工时不自动打开，修改不额外查新建回执',async t=>{
  const {ui,change,click,api,writes,checks}=await manage(t,()=>Response.json({id:savedTeam.id,version:2}))
  const current={...savedTeam,version:2}
  api.list=()=>Response.json([current])
  api.detail=()=>Response.json(current)
  click('修改团队')
  change('牵头 · 制度顾问','新分工')
  click('核对团队配置')
  await act(async()=>click('确认保存团队'))
  assert.match(ui.container.textContent!,/已保存团队.*未能核实/)
  assert.doesNotMatch(ui.container.textContent!,/合成分工|修改团队|核对原请求/)
  assert.equal(writes.length,1)
  assert.deepEqual(checks,[])
})

async function keyboardOperation(t:TestContext,mode:string,write:()=>Response|Promise<Response>){
  const page=await manage(t,write)
  const {ui,click,change}=page
  click(mode+'团队')
  if(mode!=='解散'){
    change('团队名称','键盘组')
    if(mode==='新建'){click('制度顾问');click('请假助手')}
    click('核对团队配置')
  }
  const confirm=ui.getByRole('button',{name:mode==='解散'?'确认解散':'确认保存团队'})
  confirm.focus()
  await act(async()=>confirm.click())
  return page
}

for(const mode of ['新建','修改','解散']){
  test('键盘恢复 · '+mode+'空回执与手动再失败均停在原键，确认后读结果',async t=>{
    const {ui,api,writes,checks}=await keyboardOperation(t,mode,()=>Response.json({}))
    const retry=ui.getByText('核对原请求')
    assert.ok(document.activeElement===retry && !retry.matches(':disabled'))
    assert.equal(checks.length,0)
    await act(async()=>retry.click())
    assert.ok(document.activeElement===retry && !retry.matches(':disabled'))
    const current={...savedTeam,name:'键盘组',id:mode==='新建'?crypto.randomUUID():'one',version:mode==='新建'?1:2,
      members:mode==='新建'?savedTeam.members.map(m=>({...m,focus:''})):savedTeam.members}
    api.receipt=()=>Response.json({id:current.id,version:current.version})
    api.list=()=>Response.json(mode==='解散'?[]:[current])
    api.detail=()=>Response.json(current)
    await act(async()=>retry.click())
    assert.equal(ui.queryByText('核对原请求'),null)
    assert.ok(document.activeElement===ui.getByText(/操作版本 v/))
    assert.equal(writes.length,1)
    assert.deepEqual(checks,Array(2).fill('/api/collaboration/operations/'+writes[0].requestId))
  })
}

test('键盘恢复 · 核实后刷新失败定位刷新，不代为点击',async t=>{
  const {ui,api,checks,writes}=await keyboardOperation(t,'修改',()=>Response.json({}))
  api.receipt=()=>Response.json({id:'one',version:2})
  let reads=0
  api.list=()=>{reads++;return Response.json({},{status:500})}
  ui.getByText('核对原请求').focus()
  await act(async()=>ui.getByText('核对原请求').click())
  assert.ok(document.activeElement===ui.getByText('刷新团队'))
  assert.deepEqual([reads,checks.length,writes.length],[1,1,1])
})

for(const event of ['移焦','移焦后失焦','切页','offline','pagehide','失权']){
  test('键盘恢复 · '+event+'后写入迟到不抢焦点',async t=>{
    const late=Promise.withResolvers<Response>()
    const {ui,click,writes,checks}=await keyboardOperation(t,'解散',()=>late.promise)
    const tab=ui.getByRole('button',{name:'按次协作'})
    if(event.startsWith('移焦'))tab.focus()
    if(event==='移焦后失焦')tab.blur()
    if(event==='切页'){click('按次协作');await act(async()=>click('我的团队'))}
    if(event==='offline'||event==='pagehide')act(()=>window.dispatchEvent(new window.Event(event)))
    const before=document.activeElement
    await act(async()=>late.resolve(Response.json({},{status:event==='失权'?403:200})))
    assert.ok(document.activeElement===before)
    assert.equal(writes.length,1)
    assert.equal(checks.length,0)
  })
}

test('键盘恢复 · 已确认后详情失权不定位刷新或回填内容',async t=>{
  const {ui,api}=await keyboardOperation(t,'修改',()=>Response.json({}))
  api.receipt=()=>Response.json({id:'one',version:2})
  api.detail=()=>Response.json({},{status:403})
  ui.getByText('核对原请求').focus()
  await act(async()=>ui.getByText('核对原请求').click())
  assert.match(ui.container.textContent!,/无权查看/)
  assert.ok(document.activeElement===document.body)
})

test('键盘恢复 · 待核时主动刷新返回核对按钮，刷新失权不恢复',async t=>{
  const {ui,api,writes,checks}=await keyboardOperation(t,'解散',()=>Response.json({}))
  const refresh=ui.getByText('刷新团队')
  refresh.focus()
  await act(async()=>refresh.click())
  assert.ok(document.activeElement===ui.getByText('核对原请求'))
  await act(async()=>ui.getByText('核对原请求').click())
  api.list=()=>Response.json({},{status:403})
  ui.getByText('刷新团队').focus()
  await act(async()=>ui.getByText('刷新团队').click())
  assert.ok(document.activeElement===document.body)
  assert.deepEqual([writes.length,checks.length],[1,1])
})

test('键盘恢复 · Esc 从保存和解散确认返回相应入口，不写入',async t=>{
  const {ui,click,writes}=await manage(t,()=>Response.json({}))
  for(const stop of [false,true]){
    click(stop?'解散团队':'修改团队')
    if(!stop)click('核对团队配置')
    const confirm=ui.getByText(stop?'确认解散':'确认保存团队')
    confirm.focus()
    fireEvent.keyDown(confirm,{key:'Escape'})
    assert.ok(document.activeElement===ui.getByText(stop?'解散团队':'核对团队配置'))
    if(!stop)click('取消')
  }
  assert.equal(writes.length,0)
})

const token=()=>Response.json({preview:'a'.repeat(64),previous:'',expires:Date.now()+60000})
const runId=crypto.randomUUID(),oldRunId=crypto.randomUUID()
const hiddenRun=()=>Response.json({id:runId,answers:[{status:'hidden'}]})
const hang=()=>new Promise<Response>(()=>{})
async function consult(t:TestContext){
  const submissions:Record<string,unknown>[]=[]
  const writes:string[]=[],reads:string[]=[]
  type Reply=()=>Response|Promise<Response>
  const api:Record<'preview'|'send'|'read'|'list'|'detail',Reply>={
    preview:token,send:hiddenRun,read:hiddenRun,list:()=>Response.json([savedTeam]),detail:()=>Response.json(savedTeam)}
  const view=await open(t,{teams:(url,body)=>{
    if(url.endsWith('/teams'))return api.list()
    if(url.endsWith('/teams/one'))return api.detail()
    if(url.endsWith('/team-runs'))return Response.json([{...firstRun,id:oldRunId}])
    if(url.endsWith('/preview'))return api.preview()
    if(url.endsWith('/team-run')){
      const input=JSON.parse(body!)
      submissions.push(input)
      writes.push(input.requestId)
      return api.send()
    }
    reads.push(url)
    assert.equal(body,undefined)
    return api.read()
  }})
  const {ui,click,change}=view
  click('组队协作')
  await act(async()=>click('我的团队'))
  await act(async()=>click('咨询组 · v1'))
  change('共同问题','本轮合成问题')
  async function press(name:string){
    const button=ui.getByText(name)
    button.focus()
    await act(async()=>button.click())
  }
  async function send(){await press('预览本次咨询');await press('确认发给 2 人')}
  return {...view,api,writes,reads,press,send,submissions}
}

test('C4G 预览挂起后核实配置，保留未提交的问题',async t=>{
  const {ui,api,press,writes}=await consult(t)
  api.preview=hang
  t.mock.timers.enable({apis:['setTimeout']})
  await press('预览本次咨询')
  await act(async()=>t.mock.timers.tick(10000))
  assert.match(ui.container.textContent!,/未提交/)
  assert.ok(ui.getByDisplayValue('本轮合成问题'))
  assert.ok(document.activeElement===ui.getByText('预览本次咨询'))
  assert.deepEqual(writes,[])
})

test('C4G 空结果保留原键，GET 挂起后仍可手动核对',async t=>{
  const {ui,api,send,press,writes,reads}=await consult(t)
  api.send=()=>Response.json({})
  api.read=hang
  t.mock.timers.enable({apis:['setTimeout']})
  await send()
  assert.match(ui.container.textContent!,/可能.*计费/)
  assert.ok(document.activeElement===ui.getByText('核对原请求'))
  assert.deepEqual(reads,[])
  await press('核对原请求')
  await act(async()=>t.mock.timers.tick(10000))
  assert.ok(document.activeElement===ui.getByText('核对原请求'))
  api.read=hiddenRun
  await press('核对原请求')
  assert.ok(ui.getByText('本次团队结果'))
  assert.equal(writes.length,1)
  assert.deepEqual(reads,Array(2).fill('/api/collaboration/team-requests/'+writes[0]))
})

test('C4G 生成等待覆盖运行时限，超时保留编号',async t=>{
  const {ui,api,send,writes}=await consult(t)
  api.send=hang
  t.mock.timers.enable({apis:['setTimeout']})
  await send()
  await act(async()=>t.mock.timers.tick(75000))
  assert.ok(ui.getByText('核对原请求').matches(':disabled'))
  await act(async()=>t.mock.timers.tick(80000))
  assert.ok(!ui.getByText('核对原请求').matches(':disabled'))
  assert.ok(ui.container.textContent!.includes(writes[0]))
})

test('C4G 历史结果挂起可再查，不展示错号结果',async t=>{
  const {ui,api,press}=await consult(t)
  api.read=hang
  t.mock.timers.enable({apis:['setTimeout']})
  await press('核对结果')
  await act(async()=>t.mock.timers.tick(10000))
  assert.ok(!ui.getByText('核对结果').matches(':disabled'))
  api.read=hiddenRun
  await press('核对结果')
  assert.equal(ui.queryByText('本次团队结果'),null)
})

const consultError=(status:number,code:string)=>Response.json({error:{code,message:'合成异常'}},{status})
for(const outcome of ['版本变化','分工变化','失权','正常']){
  test('C4G 无效预览后重新核实 · '+outcome,async t=>{
    const {api,ui,press,writes}=await consult(t)
    api.preview=()=>Response.json({preview:'x',previous:'',expires:Date.now()-1})
    api.detail=()=>outcome==='失权'?consultError(403,'FORBIDDEN'):Response.json({...savedTeam,
      version:outcome==='版本变化'?2:1,members:outcome==='分工变化'?[...savedTeam.members].reverse():savedTeam.members})
    await press('预览本次咨询')
    assert.ok(!ui.queryByText('确认发给 2 人'))
    assert.match(ui.container.textContent!,/未提交/)
    assert.equal(!!ui.queryByDisplayValue('本轮合成问题'),outcome==='正常')
    assert.deepEqual(writes,[])
  })
}

test('C4G 已见编号、异题、非法成员与残缺结果均不展示，合法部分结果可恢复',async t=>{
  const {api,ui,send,press,writes,reads}=await consult(t)
  const ready={employeeId:'a',lead:true,status:'ready',question:'本轮合成问题\n\n牵头建议，请独立给出主要判断和下一步。本次分工为合成分工',
    text:'本轮答复',sources:[]}
  const second={employeeId:'b',lead:false,status:'waiting'}
  api.send=()=>Response.json({id:oldRunId,answers:[{status:'hidden'}]})
  await send()
  for(const answers of [[],[ready],[{...ready,question:'其他会话'},second],[ready,{...second,employeeId:'c'}],
    [ready,ready],[{...ready,sources:null},second],[{status:'hidden',employeeId:'a',lead:true}],[{status:'ready'}]]){
    api.read=()=>Response.json({id:runId,answers})
    await press('核对原请求')
    assert.doesNotMatch(ui.container.textContent!,/本次团队结果|其他会话|本轮答复/)
    assert.ok(ui.container.textContent!.includes(writes[0]))
  }
  api.read=()=>Response.json({id:runId,answers:[ready,second]})
  await press('核对原请求')
  assert.ok(ui.getByText('本轮答复'))
  assert.ok(document.activeElement===ui.getByText('刷新本次结果'))
  assert.equal(writes.length,1)
  assert.equal(new Set(reads).size,1)
})

test('C4G 写后冲突、查无、失权均保留原键，刷新失败也不重发',async t=>{
  const {api,ui,send,press,writes,reads}=await consult(t)
  api.send=()=>consultError(409,'COLLABORATION_CHANGED')
  await send()
  api.read=()=>consultError(404,'NOT_FOUND')
  await press('核对原请求')
  assert.match(ui.container.textContent!,/未查到原请求/)
  api.read=()=>consultError(403,'FORBIDDEN')
  const retry=ui.getByText('核对原请求')
  retry.focus()
  const focus=t.mock.method(retry,'focus')
  await act(async()=>retry.click())
  assert.match(ui.container.textContent!,/无权核对/)
  assert.equal(focus.mock.callCount(),0)
  api.list=()=>consultError(409,'COLLABORATION_CHANGED')
  await press('刷新团队')
  assert.ok(document.activeElement===ui.getByText('核对原请求'))
  assert.equal(writes.length,1)
  assert.deepEqual(reads,Array(2).fill('/api/collaboration/team-requests/'+writes[0]))
})

test('C4G 登记前明确拒绝，允许刷新重新选择',async t=>{
  const {api,ui,send,reads}=await consult(t)
  api.send=()=>consultError(409,'IN_PROGRESS')
  await send()
  assert.match(ui.container.textContent!,/被拒绝/)
  assert.ok(!ui.queryByText('核对原请求'))
  assert.ok(document.activeElement===ui.getByText('刷新团队'))
  assert.deepEqual(reads,[])
})

test('C4G 已收回执后刷新失败，原键只接收同号',async t=>{
  const {api,ui,send,press,writes}=await consult(t)
  api.list=()=>Response.json(null)
  await send()
  assert.match(ui.container.textContent!,/刷新失败/)
  assert.ok(document.activeElement===ui.getByText('核对原请求'))
  api.read=()=>Response.json({id:crypto.randomUUID(),answers:[{status:'hidden'}]})
  await press('核对原请求')
  assert.ok(!ui.queryByText('本次团队结果'))
  api.read=hiddenRun
  await press('核对原请求')
  assert.ok(ui.getByText('本次团队结果'))
  assert.equal(writes.length,1)
})

test('C4G 切页保留原键，迟到写回不覆盖，换账号放弃待核',async t=>{
  const {api,ui,click,data,send,writes,reads}=await consult(t)
  const late=Promise.withResolvers<Response>()
  api.send=()=>late.promise
  await send()
  click('按次协作')
  await act(async()=>click('我的团队'))
  await act(async()=>late.resolve(hiddenRun()))
  assert.ok(ui.container.textContent!.includes(writes[0]))
  assert.ok(!ui.queryByText('本次团队结果'))
  assert.deepEqual(reads,[])
  await act(async()=>ui.rerender(createElement(CollaborationPage,{data:{...data,session:{...data.session,userId:'other'}},refresh:()=>{}})))
  click('组队协作')
  await act(async()=>click('我的团队'))
  assert.ok(!ui.container.textContent!.includes(writes[0]))
  assert.ok(!ui.queryByText('核对原请求'))
})

for(const phase of ['preview','send','read'] as const){
  test('C4G 等待期间主动移焦 · '+phase,async t=>{
    const {api,ui,press,send}=await consult(t)
    const late=Promise.withResolvers<Response>()
    api[phase]=()=>late.promise
    if(phase==='preview')await press('预览本次咨询')
    else{
      if(phase==='read')api.send=()=>Response.json({})
      await send()
      if(phase==='read')await press('核对原请求')
    }
    const other=ui.getByText('按次协作')
    other.focus()
    await act(async()=>late.resolve(phase==='preview'?token():Response.json({})))
    assert.ok(document.activeElement===other)
  })
}

test('C4G 正常首轮确认一次，刷新仅按结果编号读，失败后同号恢复',async t=>{
  const {ui,api,press,writes,reads}=await consult(t)
  await press('预览本次咨询')
  assert.ok(document.activeElement===ui.getByText('确认发给 2 人'))
  assert.deepEqual(writes,[])
  await press('确认发给 2 人')
  assert.ok(document.activeElement===ui.getByText('刷新本次结果'))
  api.read=()=>Response.json({})
  await press('刷新本次结果')
  assert.ok(!ui.queryByText('本次团队结果'))
  assert.ok(document.activeElement===ui.getByText('重新核对本次结果'))
  api.read=hiddenRun
  await press('重新核对本次结果')
  assert.ok(ui.getByText('本次团队结果'))
  assert.equal(writes.length,1)
  assert.deepEqual(reads,Array(2).fill('/api/collaboration/team-runs/'+runId))
})

test('C4G 超时后迟到的写入和核对不能覆盖后续本人结果',async t=>{
  const {ui,api,send,press,writes,reads}=await consult(t)
  const write=Promise.withResolvers<Response>(),read=Promise.withResolvers<Response>()
  api.send=()=>write.promise
  api.read=()=>read.promise
  t.mock.timers.enable({apis:['setTimeout']})
  await send()
  await act(async()=>t.mock.timers.tick(150000))
  await press('核对原请求')
  await act(async()=>t.mock.timers.tick(10000))
  api.read=hiddenRun
  await press('核对原请求')
  const stale=()=>Response.json({id:crypto.randomUUID(),answers:[{status:'failed'}]})
  await act(async()=>{write.resolve(stale());read.resolve(stale())})
  assert.ok(ui.getByText(/有不可见的分项/))
  assert.equal(writes.length,1)
  assert.deepEqual(reads,Array(2).fill('/api/collaboration/team-requests/'+writes[0]))
})

test('C4G 预览时离线清屏，迟到的预览不再确认',async t=>{
  const {ui,api,press,writes}=await consult(t)
  const late=Promise.withResolvers<Response>()
  api.preview=()=>late.promise
  await press('预览本次咨询')
  await act(async()=>window.dispatchEvent(new window.Event('offline')))
  await act(async()=>late.resolve(token()))
  assert.ok(!ui.queryByText('确认发给 2 人'))
  assert.ok(!ui.queryByDisplayValue('本轮合成问题'))
  assert.deepEqual(writes,[])
})

function previewClock(t:TestContext){
  const origin=Date.now()
  const time={elapsed:0,wall:0}
  t.mock.method(Date,'now',()=>origin+time.wall)
  t.mock.method(performance,'now',()=>time.elapsed)
  return time
}

for(const offset of [-5000,-1000,0,1000,5000]){
  test('C4G 服务端时差 '+offset+'ms，确认原样回传期限与摘要',async t=>{
    const {api,press,submissions}=await consult(t)
    const time=previewClock(t)
    const receipt={preview:'b'.repeat(64),previous:oldRunId,expires:Date.now()+120000+offset}
    api.preview=()=>Response.json(receipt)
    await press('预览本次咨询')
    time.wall=time.elapsed=119999
    await press('确认发给 2 人')
    assert.equal(submissions.length,1)
    assert.deepEqual(submissions[0],{id:'one',version:1,members:savedTeam.members,text:'本轮合成问题',
      ...receipt,requestId:submissions[0].requestId})
  })
}

test('C4G 120 秒从预览发起算，等待也计入，时钟回拨不能续期',async t=>{
  const {api,press,ui,writes}=await consult(t)
  const time=previewClock(t)
  const late=Promise.withResolvers<Response>()
  api.preview=()=>late.promise
  await press('预览本次咨询')
  time.wall=time.elapsed=9000
  await act(async()=>late.resolve(Response.json({preview:'c'.repeat(64),previous:'',expires:Date.now()+120000})))
  time.elapsed=120000
  time.wall=8000
  await press('确认发给 2 人')
  assert.match(ui.container.textContent!,/预览已过期/)
  assert.ok(document.activeElement===ui.getByText('预览本次咨询'))
  assert.deepEqual(writes,[])
  api.preview=token
  await press('预览本次咨询')
  assert.ok(ui.getByText('确认发给 2 人'))
})

test('C4G 拒绝过期和远未来期限，挂起恢复后不能沿用旧预览',async t=>{
  const {api,press,ui,writes}=await consult(t)
  const time=previewClock(t)
  for(const delta of [-1,0,180000]){
    api.preview=()=>Response.json({preview:'d'.repeat(64),previous:'',expires:Date.now()+delta})
    await press('预览本次咨询')
    assert.ok(!ui.queryByText('确认发给 2 人'))
    assert.ok(ui.getByDisplayValue('本轮合成问题'))
  }
  api.preview=()=>Response.json({preview:'d'.repeat(64),previous:'',expires:Date.now()+125000})
  await press('预览本次咨询')
  time.wall=120000
  await press('确认发给 2 人')
  assert.ok(!ui.queryByText('确认发给 2 人'))
  assert.deepEqual(writes,[])
})

test('C4G 挂起的预览超时后重新预览，迟到回执不能换掉新期限',async t=>{
  const {api,press,ui,submissions}=await consult(t)
  const late=Promise.withResolvers<Response>()
  const old={preview:'a'.repeat(64),previous:'',expires:Date.now()+120000}
  api.preview=()=>late.promise
  t.mock.timers.enable({apis:['setTimeout']})
  await press('预览本次咨询')
  await act(async()=>t.mock.timers.tick(10000))
  assert.ok(ui.getByDisplayValue('本轮合成问题'))
  const current={...old,preview:'b'.repeat(64),expires:Date.now()+125000}
  api.preview=()=>Response.json(current)
  await press('预览本次咨询')
  await act(async()=>late.resolve(Response.json(old)))
  await press('确认发给 2 人')
  assert.equal(submissions.length,1)
  assert.equal(submissions[0].preview,current.preview)
  assert.equal(submissions[0].expires,current.expires)
})

test('C4G 短期限不会被补足到 120 秒',async t=>{
  const {press,ui,writes}=await consult(t)
  const time=previewClock(t)
  await press('预览本次咨询')
  time.elapsed=time.wall=60000
  await press('确认发给 2 人')
  assert.match(ui.container.textContent!,/预览已过期/)
  assert.deepEqual(writes,[])
})

const original='Ab_12-3'
const receipt=()=>Response.json({requestId:original,result:{id:runId,answers:[{status:'hidden'}]}})
async function returnToTeams(t:TestContext){
  const view=await consult(t)
  view.click('按次协作')
  await act(async()=>view.click('我的团队'))
  view.api.read=receipt
  view.change('首轮原请求编号',original)
  return view
}

test('C4H 回到我的团队，输入法确认不查询，Enter 只读一次并定位匿名结果',async t=>{
  const {ui,gets,reads,writes}=await returnToTeams(t)
  const field=ui.getByLabelText('首轮原请求编号')
  field.focus()
  fireEvent.keyDown(field,{key:'Enter',isComposing:true})
  fireEvent.keyDown(field,{key:'Enter',repeat:true})
  assert.deepEqual(reads,[])
  await act(async()=>{fireEvent.keyDown(field,{key:'Enter'})})
  assert.deepEqual(reads,['/api/collaboration/team-receipts/'+original])
  assert.equal(gets.at(-1),reads[0])
  assert.deepEqual(writes,[])
  assert.ok(document.activeElement===ui.getByText('刷新本次结果'))
  assert.ok(ui.container.textContent!.includes('结果编号 '+runId))
})

for(const value of ['', '   ','a/b','x'.repeat(81)]){
  test('C4H 不按空号、非法号或截短号查询 '+value.length+value.slice(0,1),async t=>{
    const {ui,change,reads}=await returnToTeams(t)
    change('首轮原请求编号',value)
    fireEvent.keyDown(ui.getByLabelText('首轮原请求编号'),{key:'Enter'})
    assert.ok(ui.getByText('按编号核对').matches(':disabled'))
    assert.deepEqual(reads,[])
  })
}

for(const [name,reply] of Object.entries({
  错号:()=>Response.json({requestId:'other',result:{id:runId,answers:[{status:'hidden'}]}}),
  匿名夹带:()=>Response.json({requestId:original,result:{id:runId,answers:[{status:'hidden',text:'不可见'}]}}),
  查无:()=>Response.json({error:{message:'不可见'}},{status:404}),
  空回执:()=>Response.json(null),
})){
  test('C4H '+name+' 不认定未提交，保留输入并可手动再查',async t=>{
    const {api,ui,press,reads}=await returnToTeams(t)
    api.read=reply
    await press('按编号核对')
    assert.ok(!ui.queryByText('本次团队结果'))
    assert.match(ui.container.textContent!,/可能已计费.*请勿重复提交/)
    assert.doesNotMatch(ui.container.textContent!,/不可见/)
    assert.ok(document.activeElement===ui.getByDisplayValue(original))
    assert.equal(reads.length,1)
    api.read=receipt
    await press('按编号核对')
    assert.ok(ui.getByText('本次团队结果'))
    assert.equal(reads.length,2)
  })
}

test('C4H 草稿、预览和待核优先，始终沿用原请求核对',async t=>{
  const {ui,api,press,reads,writes}=await consult(t)
  assert.ok(!ui.queryByLabelText('首轮原请求编号'))
  assert.ok(!ui.queryByLabelText(configLabel))
  await press('预览本次咨询')
  assert.ok(!ui.queryByLabelText('首轮原请求编号'))
  assert.ok(!ui.queryByLabelText(configLabel))
  api.send=()=>Response.json({})
  await press('确认发给 2 人')
  assert.ok(!ui.queryByLabelText('首轮原请求编号'))
  assert.ok(!ui.queryByLabelText(configLabel))
  await press('核对原请求')
  assert.deepEqual(reads,['/api/collaboration/team-requests/'+writes[0]])
})

for(const event of ['超时','换账号','离页','移焦']){
  test('C4H 在途重复点击不重查，迟到响应 · '+event,async t=>{
    const {ui,api,press,click,data,reads}=await returnToTeams(t)
    const late=Promise.withResolvers<Response>()
    api.read=()=>late.promise
    if(event==='超时')t.mock.timers.enable({apis:['setTimeout']})
    await press('按编号核对')
    fireEvent.click(ui.getByText('按编号核对'))
    assert.equal(reads.length,1)
    const other=ui.getByText('按次协作')
    if(event==='超时'){
      await act(async()=>t.mock.timers.tick(10000))
      assert.ok(document.activeElement===ui.getByDisplayValue(original))
      assert.match(ui.container.textContent!,/可能已计费/)
    }else if(event==='换账号'){
      await act(async()=>ui.rerender(createElement(CollaborationPage,{data:{...data,session:{...data.session,userId:'other'}},refresh:()=>{}})))
      click('组队协作')
      await act(async()=>click('我的团队'))
    }else if(event==='离页'){
      click('按次协作')
      await act(async()=>click('我的团队'))
    }else other.focus()
    await act(async()=>late.resolve(receipt()))
    assert.equal(!!ui.queryByText('本次团队结果'),event==='移焦')
    if(event==='移焦')assert.ok(document.activeElement===other)
    if(event==='换账号'||event==='离页')assert.ok(!ui.queryByDisplayValue(original))
    assert.equal(reads.length,1)
  })
}

test('C4H 失权清除旧结果、原编号和团队，不恢复焦点',async t=>{
  const {ui,api,press}=await returnToTeams(t)
  await press('按编号核对')
  assert.ok(ui.getByText('本次团队结果'))
  api.read=()=>Response.json({error:{message:'秘密'}},{status:403})
  await press('按编号核对')
  assert.ok(!ui.queryByDisplayValue(original))
  assert.doesNotMatch(ui.container.textContent!,/秘密|本次团队结果|咨询组/)
  assert.match(ui.container.textContent!,/当前无权核对/)
  assert.ok(document.activeElement!==ui.getByLabelText('首轮原请求编号'))
})

test('C4H 展开获准首轮，改号立即收起旧内容，新查询不沿用旧结果',async t=>{
  const {api,press,answer,ui,change,reads}=await returnToTeams(t)
  api.read=()=>Response.json({requestId:original,result:{...answer,id:runId}})
  await press('按编号核对')
  assert.ok(ui.getByText('独立意见一'))
  assert.ok(ui.getByText('资料一'))
  change('首轮原请求编号','new')
  assert.doesNotMatch(ui.container.textContent!,/独立意见一|资料一/)
  await press('按编号核对')
  assert.ok(!ui.queryByText('本次团队结果'))
  assert.deepEqual(reads,[original,'new'].map(k=>'/api/collaboration/team-receipts/'+k))
})

for(const [status,reason] of [[404,'未查到该请求'],[500,'未能核实该请求']] as const){
  test('C4H '+status+' 改号与 Esc 后反馈只指向已查编号，失权不留旧号',async t=>{
    const {ui,api,change,press,reads,writes}=await returnToTeams(t)
    api.read=()=>Response.json({error:{message:'不可见'}},{status})
    await press('按编号核对')
    const field=ui.getByLabelText('首轮原请求编号')
    assert.ok(document.activeElement===field)
    change('首轮原请求编号','next-B')
    const afterChange=ui.getByText(new RegExp(reason)).textContent
    fireEvent.keyDown(field,{key:'Escape'})
    assert.ok(ui.getByLabelText('首轮原请求编号')===field)
    assert.equal((field as HTMLInputElement).value,'')
    const afterEscape=ui.getByText(new RegExp(reason)).textContent
    assert.deepEqual(reads,['/api/collaboration/team-receipts/'+original])
    for(const feedback of [afterChange,afterEscape]){
      assert.ok(feedback?.includes('原请求编号「'+original+'」'),feedback??'')
      assert.doesNotMatch(feedback,/next-B/)
      assert.match(feedback,/可能已计费.*请勿重复提交/)
    }
    change('首轮原请求编号','next-B')
    api.read=()=>Response.json({error:{message:original}},{status:403})
    await press('按编号核对')
    assert.deepEqual(reads,[original,'next-B'].map(k=>'/api/collaboration/team-receipts/'+k))
    assert.deepEqual(writes,[])
    assert.match(ui.container.textContent!,/当前无权核对.*可能已计费/)
    assert.doesNotMatch(ui.container.textContent!,/Ab_12-3|next-B/)
    assert.ok(!ui.queryByDisplayValue('next-B'))
  })
}

const configLabel='配置操作原请求编号'
const configButton='核对配置操作'
const configReceipt={requestId:original,id:crypto.randomUUID(),version:1,currentVersion:3,dissolved:false,currentName:'现用名称'}
test('C4I 离页后同号分开查询，配置只读一次并核对版本和现名',async t=>{
  const {ui,api,change,reads,writes,press}=await returnToTeams(t)
  const field=ui.getByLabelText(configLabel)
  change(configLabel,original)
  field.focus()
  for(const init of [{isComposing:true},{repeat:true}])fireEvent.keyDown(field,{key:'Enter',...init})
  assert.deepEqual(reads,[])
  api.read=()=>Response.json(configReceipt)
  await act(async()=>{fireEvent.keyDown(field,{key:'Enter'})})
  assert.deepEqual(reads,['/api/collaboration/operation-receipts/'+original])
  assert.ok(document.activeElement===field)
  assert.ok(ui.container.textContent!.includes(configReceipt.id))
  assert.match(ui.container.textContent!,/操作版本 v1.*当前版本 v3.*当前名称「现用名称」/)
  change(configLabel,'new')
  assert.doesNotMatch(ui.container.textContent!,/现用名称/)
  api.read=receipt
  await press('按编号核对')
  assert.equal(reads[1],'/api/collaboration/team-receipts/'+original)
  assert.ok(ui.getByText('本次团队结果'))
  assert.deepEqual(writes,[])
})

test('C4I 解散只说明当前状态，不倒推原操作，不沿用首轮或配置的旧结果',async t=>{
  const {ui,api,press,change,reads,writes}=await returnToTeams(t)
  api.read=()=>Response.json({error:{message:'无记录'}},{status:404})
  await press('按编号核对')
  const stopped={requestId:original,id:configReceipt.id,version:2,currentVersion:4,dissolved:true}
  api.read=()=>Response.json(stopped)
  change(configLabel,original)
  await press(configButton)
  assert.match(ui.container.textContent!,/操作版本 v2.*当前版本 v4.*当前已解散/)
  assert.match(ui.container.textContent!,/可能已计费/)
  assert.doesNotMatch(ui.container.textContent!,/已保存团队|团队已解散|当前名称「/)
  assert.deepEqual(reads,['team-receipts','operation-receipts'].map(x=>'/api/collaboration/'+x+'/'+original))
  assert.deepEqual(writes,[])
})

for(const [label,patch] of Object.entries({
  错号:{requestId:'other'},错团队格式:{id:'bad'},版本倒退:{version:4},零版本:{version:0},
  非整数:{currentVersion:3.5},缺名称:{currentName:undefined},解散带名称:{dissolved:true},
  首版解散:{dissolved:true,currentName:undefined,currentVersion:1},多余字段:{digest:'secret'},状态缺失:{dissolved:undefined}
})){
  test('C4I 保守拒绝'+label,async t=>{
    const {ui,api,change,press,reads,writes}=await returnToTeams(t)
    change(configLabel,original)
    api.read=()=>Response.json({...configReceipt,...patch})
    await press(configButton)
    assert.match(ui.container.textContent!,/未能核实配置操作原请求编号「Ab_12-3」.*请勿重复提交/)
    assert.doesNotMatch(ui.container.textContent!,/操作版本|现用名称|secret/)
    assert.ok(document.activeElement===ui.getByLabelText(configLabel))
    assert.deepEqual(reads,['/api/collaboration/operation-receipts/'+original])
    assert.deepEqual(writes,[])
  })
}

test('C4I 非法编号不查，查无不换入口，改号清提示，失权清屏',async t=>{
  const {ui,api,change,press,reads,writes}=await returnToTeams(t)
  const field=ui.getByLabelText(configLabel)
  for(const value of [' ','a/b','a'.repeat(81)]){
    change(configLabel,value)
    fireEvent.keyDown(field,{key:'Enter'})
    assert.ok(ui.getByText(configButton).matches(':disabled'))
  }
  change(configLabel,'absent')
  api.read=()=>Response.json({},{status:404})
  await press(configButton)
  assert.match(ui.container.textContent!,/未查到配置操作原请求编号「absent」.*无法确认是否提交/)
  change(configLabel,original)
  assert.doesNotMatch(ui.container.textContent!,/absent/)
  api.read=()=>Response.json(configReceipt)
  await press(configButton)
  assert.match(ui.container.textContent!,/现用名称/)
  api.read=()=>Response.json({error:{message:'秘密'}},{status:403})
  await press(configButton)
  assert.match(ui.container.textContent!,/无权核对配置操作/)
  assert.doesNotMatch(ui.container.textContent!,/现用名称|咨询组|秘密|Ab_12-3/)
  assert.ok(!ui.queryByDisplayValue(original))
  assert.ok(document.activeElement!==field)
  assert.deepEqual(reads,['absent',original,original].map(x=>'/api/collaboration/operation-receipts/'+x))
  assert.deepEqual(writes,[])
})

for(const event of ['超时后换号','换账号','移焦','离线']){
  test('C4I 在途重复点击不重查，迟到响应 · '+event,async t=>{
    const {ui,api,press,change,reads,writes,data}=await returnToTeams(t)
    change(configLabel,original)
    const late=Promise.withResolvers<Response>()
    api.read=()=>late.promise
    if(event==='超时后换号')t.mock.timers.enable({apis:['setTimeout']})
    await press(configButton)
    fireEvent.click(ui.getByText(configButton))
    const other=ui.getByText('按次协作')
    if(event==='超时后换号'){
      await act(async()=>t.mock.timers.tick(10000))
      assert.match(ui.container.textContent!,/未能核实配置操作/)
      change(configLabel,'new')
      api.read=()=>Response.json({...configReceipt,requestId:'new',currentName:'新号结果'})
      await press(configButton)
    }else if(event==='换账号'){
      await act(async()=>ui.rerender(createElement(CollaborationPage,{data:{...data,session:{...data.session,userId:'other'}},refresh:()=>{}})))
    }else if(event==='离线')act(()=>window.dispatchEvent(new window.Event('offline')))
    else other.focus()
    await act(async()=>late.resolve(Response.json(configReceipt)))
    assert.equal(ui.container.textContent!.includes('现用名称'),event==='移焦')
    if(event==='超时后换号')assert.match(ui.container.textContent!,/新号结果/)
    if(event==='移焦')assert.ok(document.activeElement===other)
    assert.equal(reads.length,event==='超时后换号'?2:1)
    assert.deepEqual(writes,[])
  })
}

test('C4I 编辑及配置待核期间不开放手输入口',async t=>{
  const {ui,click,checks,writes}=await manage(t,()=>Response.json({}))
  click('修改团队')
  assert.ok(!ui.queryByLabelText(configLabel))
  click('核对团队配置')
  await act(async()=>click('确认保存团队'))
  assert.ok(ui.getByText('核对原请求'))
  assert.match(ui.container.textContent!,/配置操作原请求编号 /)
  assert.ok(!ui.queryByLabelText(configLabel))
  assert.deepEqual(checks,[])
  assert.equal(writes.length,1)
})
