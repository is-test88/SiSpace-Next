import {decodeSpec, examples, trial} from '../workflows/procedure.ts'
import assert from 'node:assert/strict'
import {after,test,type TestContext} from 'node:test'
import {JSDOM} from 'jsdom'
import type {WorkflowDetail} from '../workflows/index.ts'
import {createElement} from 'react'

const {window} = new JSDOM('<!doctype html><html lang="zh-CN"><body></body></html>')
Object.assign(globalThis,{window,document:window.document,HTMLElement:window.HTMLElement})
window.HTMLDialogElement.prototype.showModal = function(){this.open=true}
window.HTMLDialogElement.prototype.close = function(){this.open=false}
const {act,cleanup,render,fireEvent} = await import('@testing-library/react')
const {initialize,clearSession} = await import('../web/api.ts')
const {WorkflowsPage} = await import('../web/workflows.tsx')
after(()=>window.close())

test('D2 · 我的事项仅手动按编号核对，断线、改号、权限失效清除结果',async t=>{
  const sent:unknown[]=[]
  let enabled=false
  const id='a38a3ed4-ae93-46a3-83e5-3bab49c40162'
  const result={id,checkedAt:Date.now(),state:'completed',result:'verified'}
  t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
    if(url==='/api/session')return Response.json({name:'本人',auth:'team',userId:'owner',mode:'offline',csrf:'test'})
    if(url==='/api/workflows')return Response.json({userId:'owner',programs:[],reviewers:[],cases:[],canReconcile:enabled})
    if(url!=='/api/workflows/reconcile')return Response.json([])
    assert.equal(init.method,'POST')
    assert.equal(new Headers(init.headers).get('x-csrf-token'),'test')
    sent.push(JSON.parse(String(init.body)))
    if(sent.length===1)return Response.json({...result,state:'review',result:'not_found',nextStep:'未查到原动作。'})
    if(sent.length===2)throw Error('中断')
    if(sent.length===3)return Response.json({...result,id:'wrong'})
    if(sent.length===5)return Response.json({error:{code:'FORBIDDEN',message:'核对权限失效'}},{status:403})
    return Response.json(result)
  })
  const data=await initialize()
  const ui=render(createElement(WorkflowsPage,{data,refresh(){}}))
  t.after(()=>{cleanup();clearSession()})
  const mine=await ui.findByText('我的事项')
  const click=async (node:HTMLElement)=>{await act(async()=>{fireEvent.click(node)})}
  await click(mine)
  assert.equal(ui.queryByLabelText('动作编号'),null)
  enabled=true
  await click(ui.getByText('刷新'))
  const input=ui.getByLabelText('动作编号')
  fireEvent.change(input,{target:{value:id}})
  assert.equal(sent.length,0)
  const check=ui.getByText('核对结果')
  await click(check)
  ui.getByText(/待核 ·/)
  ui.getByText(/本次核对/)
  for(let i=0;i<2;i++){
    await click(check)
    ui.getByText(/未能确认结果/)
    assert.equal(ui.queryByText(/本次核对/),null)
  }
  await click(check)
  ui.getByText(/已完成 ·/)
  await click(check)
  ui.getByText('核对权限失效')
  assert.equal(ui.queryByText(/已完成 ·/),null)
  await click(check)
  fireEvent.change(input,{target:{value:'新编号'}})
  assert.equal(ui.queryByText(/本次核对/),null)
  enabled=false
  await click(ui.getByText('刷新'))
  assert.equal(ui.queryByLabelText('动作编号'),null)
  assert.deepEqual(sent,Array(6).fill({id}))
})

async function renderCase(t:TestContext,rejected:boolean) {
  return renderCaseWithForm(t,rejected)
}

async function renderCaseWithForm(t:TestContext,rejected:boolean,agreement?:Record<string,string>|null,approved=false) {
  const previews:Record<string,unknown>[]=[]
  const sent:Record<string,unknown>[]=[]
  const form={subject:'批次-12',date:'2026-12-12',basis:'数据 v1',facts:'确认原始数据',rows:'项目A|90|100'}
  const kind=agreement===undefined?'travel':'agreement'
  const item={...form,id:'case1',title:'差异核对',kind,version:1,creator:'owner',reviewer:'lin',
    state:approved?'approved':rejected?'rejected':'working',needsReviewer:!approved&&!rejected,created:1}
  const next={...item,id:'case2',state:'pending',needsReviewer:false,reviewer:'zhou',version:rejected?2:1}
  const faults:Record<string,()=>Response|Promise<Response>>={}
  const cause=rejected?'revise':'reassign'
  const requests=t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
    if(url==='/api/session')return Response.json({name:'申请人',auth:'team',userId:'owner',mode:'offline',csrf:'test'})
    if(url==='/api/workflows/case1')return faults.original?.() ?? Response.json({...item,draft:'旧版草稿独有内容',live:false,steps:['原清单唯一项'],
      events:rejected?[{at:0,member:'lin',action:'reject',note:'缺少订单更正记录'}]:[],form:rejected?(agreement===undefined?form:agreement):undefined})
    if(url==='/api/workflows/case2')return faults.detail?.() ?? Response.json({...next,draft:'新申请',live:true,
      previous:{id:'case1',reason:cause},events:[]})
    if(url!=='/api/workflows')return Response.json([])
    if(init.body){
      const body=JSON.parse(String(init.body))
      if(body.action==='preview'){
        previews.push(body)
        return faults.preview?.() ?? Response.json({id:'case1',version:2,draft:'当次服务端修订稿',digest:'b'.repeat(64),
          reviewer:{userId:'zhou',name:'周同事'}})
      }
      sent.push(body)
      return faults.post?.() ?? Response.json({id:'case2'})
    }
    return faults.list?.() ?? Response.json({admin:false,userId:'owner',programs:[{key:kind,active:{title:'新版对账',version:2,steps:'先核对日期'}}],
      reviewers:[{userId:'owner',name:'本人',grantId:'self'},{userId:'zhou',name:'周同事',grantId:'target'}],
      cases:sent.length && !faults.post?[next,{...item,followup:cause}]:[item]})
  })
  const data=await initialize()
  const ui=render(createElement(WorkflowsPage,{data,refresh(){}}))
  t.after(()=>{cleanup();clearSession()})
  await ui.findByRole('button',{name:'我的事项'})
  await act(async()=>{fireEvent.click(ui.getByRole('button',{name:'我的事项'}))})
  fireEvent.change(ui.getByRole('searchbox',{name:'申请编号'}),{target:{value:'case1'}})
  fireEvent.click(ui.getByRole('button',{name:approved?/草稿已通过/:rejected?/已退回/:/待改派/}))
  await ui.findByRole('dialog')
  return {ui,sent,form,faults,requests,previews}
}

test('修订预览 · 核对原单、版本、当次材料和复核人，错号或编辑后不可提交',async t=>{
  const {ui,previews,sent,faults,form}=await renderCase(t,true)
  fireEvent.click(ui.getByText('修订后重提'))
  fireEvent.change(ui.getByRole('combobox'),{target:{value:'target'}})
  const preview=()=>act(async()=>{fireEvent.click(ui.getByText('预览草稿'))})
  assert.ok(!ui.queryByText('确认重提'))
  faults.preview=()=>Response.json({id:'caseX',version:2,draft:'错单正文',digest:'b'.repeat(64),reviewer:{userId:'zhou',name:'周同事'}})
  await preview()
  assert.equal(ui.queryByText('错单正文'),null)
  assert.ok(!ui.queryByText('确认重提'))
  delete faults.preview
  await preview()
  assert.deepEqual(previews,[0,1].map(()=>({action:'preview',id:'case1',version:2,grantId:'target',input:form})))
  ui.getByText('当次服务端修订稿')
  ui.getByText(/原申请编号 case1/)
  assert.ok(ui.getByText('确认重提').matches(':disabled'))
  fireEvent.click(ui.getByRole('checkbox'))
  fireEvent.change(ui.getByRole('combobox'),{target:{value:''}})
  assert.equal(ui.queryByText('当次服务端修订稿'),null)
  assert.ok(!ui.queryByText('确认重提'))
  assert.deepEqual(sent,[])
})

async function openRevision(t:TestContext){
  const ctx=await renderCase(t,true)
  const {ui}=ctx
  const click=(name:string)=>act(async()=>{fireEvent.click(ui.getByText(name))})
  await click('修订后重提')
  fireEvent.change(ui.getByRole('combobox'),{target:{value:'target'}})
  fireEvent.change(ui.getByLabelText('已核实事实'),{target:{value:'本次补充'}})
  return {...ctx,click}
}

test('修订预览 · 跨日冲突保留输入，重新预览并确认才重送',async t=>{
  const {ui,click,faults,sent,previews}=await openRevision(t)
  await click('预览草稿')
  fireEvent.click(ui.getByRole('checkbox'))
  faults.post=()=>Response.json({error:{code:'WORKFLOW_CHANGED',message:'日期变化'}},{status:409})
  await click('确认重提')
  ui.getByText(/日期变化/)
  ui.getByDisplayValue('本次补充')
  assert.ok(!ui.queryByText('确认重提'))
  assert.ok(!ui.queryByText('核对提交结果'))
  assert.equal(sent.length,1)
  delete faults.post
  faults.preview=()=>Response.json({id:'case1',version:2,draft:'次日新稿',digest:'f'.repeat(64),reviewer:{userId:'zhou',name:'周同事'}})
  await click('预览草稿')
  ui.getByText('次日新稿')
  assert.ok(ui.getByText('确认重提').matches(':disabled'))
  assert.deepEqual(previews[1],previews[0])
  fireEvent.click(ui.getByRole('checkbox'))
  await click('确认重提')
  assert.deepEqual(sent[1],{...sent[0],previewDigest:'f'.repeat(64)})
  ui.getByText('新申请')
})

async function retryRevision(t:TestContext){
  const ctx=await openRevision(t)
  const {ui,click,faults}=ctx
  await click('预览草稿')
  fireEvent.click(ui.getByRole('checkbox'))
  faults.post=()=>{throw Error('断线')}
  await click('确认重提')
  faults.post=()=>Response.json({id:null})
  await click('核对提交结果')
  return ctx
}

const dateConflict=()=>Response.json({error:{code:'WORKFLOW_CHANGED',message:'日期变化'}},{status:409})

test('重试修订冲突 · 断线查无后跨日，原键与原单核实后保留材料，须重新确认',async t=>{
  const {ui,click,faults,sent,previews}=await retryRevision(t)
  faults.post=()=>sent.at(-1)?.action==='revise'?dateConflict():Response.json({id:null})
  await click('按原申请重试')
  assert.ok(ui.queryByText('预览草稿'))
  ui.getByDisplayValue('本次补充')
  assert.ok(!ui.queryByText('按原申请重试'))
  assert.ok(!ui.queryByText('当次服务端修订稿'))
  assert.deepEqual(sent,[sent[0],sent[1],sent[0],sent[1],sent[1]])
  assert.deepEqual(sent[1],{action:'receipt',requestId:sent[0].requestId})
  faults.preview=()=>Response.json({id:'case1',version:2,draft:'次日稿',digest:'f'.repeat(64),reviewer:{userId:'zhou',name:'周同事'}})
  await click('预览草稿')
  assert.deepEqual(previews[1],previews[0])
  assert.ok(ui.getByText('确认重提').matches(':disabled'))
  fireEvent.click(ui.getByRole('checkbox'))
  delete faults.post
  await click('确认重提')
  assert.deepEqual(sent[5],{...sent[0],previewDigest:'f'.repeat(64)})
  ui.getByText('新申请')
})

for(const stage of ['首次查账','原单读完后']){
  test('重试修订冲突 · '+stage+'查到原键已成单，展示编号不再提交',async t=>{
    const {ui,click,faults,sent}=await retryRevision(t)
    let reads=0
    faults.post=()=>sent.at(-1)?.action==='revise'?dateConflict():
      Response.json({id:++reads===1 && stage==='原单读完后'?null:'case2'})
    await click('按原申请重试')
    ui.getByText(/已提交复核，申请编号 case2/)
    ui.getByText('新申请')
    assert.equal(reads,stage==='首次查账'?1:2)
    assert.equal(sent.filter(b=>b.action==='revise').length,2)
    assert.ok(!ui.queryByText('预览草稿'))
  })
}

test('重试修订冲突 · 其他请求已建后续，不冒认本次回执也不解冻重提',async t=>{
  const {ui,click,faults,sent}=await retryRevision(t)
  faults.post=()=>sent.at(-1)?.action==='revise'?dateConflict():Response.json({id:null})
  faults.original=()=>Response.json({id:'case1',kind:'travel',creator:'owner',state:'rejected',events:[],
    title:'原单',version:1,draft:'旧版草稿独有内容',next:{id:'other',reason:'revise'}})
  await click('按原申请重试')
  ui.getByText('查看修订后的申请')
  assert.doesNotMatch(document.body.textContent!,/已提交复核|预览草稿|按原申请重试|确认重提/)
  assert.equal(sent.filter(b=>b.action==='revise').length,2)
})

for(const failure of ['断线','超时','回执缺失','详情失败']){
  test('重试修订冲突 · '+failure+'仍冻结，手动核对只能读',async t=>{
    const {ui,click,faults,sent}=await retryRevision(t)
    const late=Promise.withResolvers<Response>()
    t.mock.timers.enable({apis:['setTimeout']})
    faults.post=()=>{
      if(sent.at(-1)?.action==='revise')return dateConflict()
      if(failure==='断线')throw Error('断线')
      if(failure==='超时')return late.promise
      return Response.json(failure==='回执缺失'?{}:{id:null})
    }
    if(failure==='详情失败')faults.original=()=>{throw Error('断线')}
    await click('按原申请重试')
    if(failure==='超时')await act(async()=>{t.mock.timers.tick(15000)})
    assert.ok(!ui.queryByText('预览草稿'))
    assert.ok(!ui.queryByText('按原申请重试'))
    assert.ok(ui.getByDisplayValue('本次补充').matches(':disabled'))
    faults.post=()=>Response.json({id:null})
    delete faults.original
    await click('核对提交结果')
    await act(async()=>late.resolve(Response.json({id:'迟到'})))
    ui.getByText('预览草稿')
    assert.ok(!ui.getByDisplayValue('本次补充').matches(':disabled'))
    assert.equal(sent.filter(b=>b.action==='revise').length,2)
    assert.ok(sent.slice(3).every(b=>b.action==='receipt' && b.requestId===sent[0].requestId))
  })
}

test('重试修订冲突 · 原提交仍在途时查无不解冻，迟到成功按原键核实',async t=>{
  const {ui,click,faults,sent}=await openRevision(t)
  await click('预览草稿')
  fireEvent.click(ui.getByRole('checkbox'))
  const late=Promise.withResolvers<Response>()
  t.mock.timers.enable({apis:['setTimeout']})
  faults.post=()=>late.promise
  await click('确认重提')
  await act(async()=>{t.mock.timers.tick(15000)})
  faults.post=()=>sent.at(-1)?.action==='revise'?dateConflict():Response.json({id:null})
  await click('核对提交结果')
  await click('按原申请重试')
  ui.getByText(/原提交仍在等待响应/)
  assert.ok(!ui.queryByText('按原申请重试'))
  assert.ok(!ui.queryByText('预览草稿'))
  await act(async()=>late.resolve(Response.json({id:'case2'})))
  assert.ok(!ui.queryByText('新申请'))
  delete faults.post
  await click('核对提交结果')
  ui.getByText('新申请')
  assert.equal(sent.filter(b=>b.action==='revise').length,2)
})

test('重试修订冲突 · 原单撤权清屏，禁止继续查账或重提',async t=>{
  const {ui,click,faults,sent}=await retryRevision(t)
  faults.post=()=>sent.at(-1)?.action==='revise'?dateConflict():Response.json({id:null})
  faults.original=()=>new Response(null,{status:403})
  await click('按原申请重试')
  assert.ok(!ui.queryByRole('dialog'))
  assert.ok(!ui.queryByDisplayValue('本次补充'))
  assert.doesNotMatch(document.body.textContent!,/核对提交结果|按原申请重试|确认重提/)
  assert.equal(sent.filter(b=>b.action==='revise').length,2)
})

test('改派重试冲突 · 沿用原键待核，不进入修订重预览',async t=>{
  const {ui,sent,faults}=await renderCase(t,false)
  const click=(name:string)=>act(async()=>{fireEvent.click(ui.getByText(name))})
  await click('改派复核人')
  fireEvent.change(ui.getByRole('combobox'),{target:{value:'target'}})
  fireEvent.click(ui.getByRole('checkbox'))
  faults.post=()=>{throw Error('断线')}
  await click('确认改派')
  faults.post=()=>Response.json({id:null})
  await click('核对提交结果')
  faults.post=dateConflict
  await click('按原申请重试')
  ui.getByText('核对提交结果')
  assert.deepEqual(sent,[sent[0],{action:'receipt',requestId:sent[0].requestId},sent[0]])
  assert.ok(!ui.queryByText('预览草稿'))
})

test('修订预览 · 超时后重读，迟到响应不可替换',async t=>{
  const {ui,click,faults,sent}=await openRevision(t)
  t.mock.timers.enable({apis:['setTimeout']})
  const late=Promise.withResolvers<Response>()
  faults.preview=()=>late.promise
  await click('预览草稿')
  await act(async()=>{t.mock.timers.tick(15000)})
  ui.getByText(/预览超时/)
  delete faults.preview
  await click('预览草稿')
  await act(async()=>late.resolve(Response.json({id:'case1',version:2,draft:'迟到旧稿',digest:'a'.repeat(64),reviewer:{userId:'zhou',name:'周同事'}})))
  ui.getByText('当次服务端修订稿')
  assert.deepEqual(sent,[])
})

test('修订预览 · 编辑后继续核验原单权限，失权清屏',async t=>{
  t.mock.timers.enable({apis:['setInterval']})
  const {ui,click,faults,sent}=await openRevision(t)
  await click('预览草稿')
  fireEvent.change(ui.getByLabelText('已核实事实'),{target:{value:'再编辑'}})
  faults.original=()=>new Response(null,{status:403})
  await act(async()=>{t.mock.timers.tick(5000)})
  assert.ok(!ui.queryByRole('dialog'))
  assert.ok(!ui.queryByDisplayValue('再编辑'))
  assert.deepEqual(sent,[])
})

test('修订预览 · 换版及复核人重授停止确认，保留材料，重新选人',async t=>{
  t.mock.timers.enable({apis:['setInterval']})
  const {ui,click,faults,sent}=await openRevision(t)
  await click('预览草稿')
  fireEvent.click(ui.getByRole('checkbox'))
  faults.list=()=>Response.json({userId:'owner',cases:[],programs:[{key:'travel',active:{title:'新流程',version:3,steps:'今天核对'}}],
    reviewers:[{grantId:'renewed',name:'周同事',userId:'zhou'}]})
  await act(async()=>{t.mock.timers.tick(5000)})
  ui.getByDisplayValue('本次补充')
  ui.getByText('今天核对')
  assert.ok(!ui.queryByText('确认重提'))
  assert.equal((ui.getByRole('combobox') as HTMLSelectElement).value,'')
  assert.ok(ui.getByText('预览草稿').matches(':disabled'))
  assert.deepEqual(sent,[])
})

test('修订预览 · 暂无复核人时保留材料，名单恢复后须重选',async t=>{
  t.mock.timers.enable({apis:['setInterval']})
  const {ui,click,faults,sent}=await openRevision(t)
  await click('预览草稿')
  faults.list=()=>Response.json({userId:'owner',cases:[],programs:[{key:'travel',active:{title:'新版对账',version:2,steps:'先核对日期'}}],
    reviewers:[]})
  await act(async()=>{t.mock.timers.tick(5000)})
  ui.getByText(/名单会自动刷新/)
  ui.getByDisplayValue('本次补充')
  assert.ok(!ui.queryByText('确认重提'))
  faults.list=()=>Response.json({userId:'owner',cases:[],programs:[{key:'travel',active:{title:'新版对账',version:2,steps:'先核对日期'}}],
    reviewers:[{userId:'lin',name:'林同事',grantId:'other'}]})
  await act(async()=>{t.mock.timers.tick(5000)})
  ui.getByRole('option',{name:/林同事/})
  ui.getByDisplayValue('本次补充')
  assert.ok(ui.getByText('预览草稿').matches(':disabled'))
  assert.deepEqual(sent,[])
})

for(const rejected of [true,false]){
  const label=rejected?'重提':'改派'
  async function prepare(t:TestContext){
    const ctx=await renderCase(t,rejected)
    const {ui}=ctx
    const click=async(name:string)=>act(async()=>{fireEvent.click(ui.getByText(name))})
    await click(rejected?'修订后重提':'改派复核人')
    fireEvent.change(ui.getByRole('combobox'),{target:{value:'target'}})
    if(rejected)await click('预览草稿')
    fireEvent.click(ui.getByRole('checkbox'))
    return {...ctx,click,submit:()=>click('确认'+label)}
  }

  for(const first of ['刷新','打开详情']){
    test(label+' · 新回执清除旧筛选，首次'+first+'后保留重新输入的编号',async t=>{
      const {ui,submit,requests,sent,faults}=await prepare(t)
      const field=()=>ui.getByRole('searchbox',{name:'申请编号'}) as HTMLInputElement
      const press=async(name:string|RegExp)=>act(async()=>{fireEvent.click(ui.getByRole('button',{name}))})
      await submit()
      ui.getByText('新申请')
      await press('关闭')
      assert.equal(field().value,'')
      ui.getByRole('button',{name:/批次-12.*case2/})
      const before=requests.mock.callCount()
      fireEvent.change(field(),{target:{value:'case1'}})
      assert.equal(requests.mock.callCount(),before)
      if(first==='刷新')await press('刷新')
      else {
        await press(/批次-12.*case1/)
        ui.getByText('旧版草稿独有内容')
        await press('关闭')
      }
      assert.equal(field().value,'case1')
      assert.equal(ui.queryByRole('button',{name:/批次-12.*case2/}),null)
      assert.equal(requests.mock.callCount(),before+(first==='刷新'?1:2))
      assert.equal(sent.length,1)
      faults.list=()=>new Response(null,{status:403})
      await press('刷新')
      assert.equal(ui.queryByRole('searchbox'),null)
      delete faults.list
      await press('重试')
      assert.equal(field().value,'')
    })
  }

  for(const failure of ['断线','空回执','服务端失败']){
    test(label+' · '+failure+'时冻结原申请，查无后仅按原内容重试',async t=>{
      const {ui,sent,faults,click,submit}=await prepare(t)
      faults.post=()=>{
        if(failure==='断线')throw Error('连接中断')
        return Response.json({}, {status:failure==='空回执'?200:503})
      }
      await submit()
      assert.doesNotMatch(document.body.textContent!,/已处理/)
      assert.ok(ui.queryByText('核对提交结果'))
      assert.equal(ui.queryByText('确认'+label),null)
      assert.equal(ui.queryByText('按原申请重试'),null)
      assert.ok(ui.getByRole('combobox').matches(':disabled'))
      assert.ok(ui.getByRole('checkbox').matches(':disabled'))
      fireEvent.change(ui.getByRole('combobox'),{target:{value:''}})
      assert.equal((ui.getByRole('combobox') as HTMLSelectElement).value,'target')
      if(rejected){
        const rows=ui.getByLabelText(/每行一条/) as HTMLTextAreaElement
        assert.ok(rows.matches(':disabled'))
        fireEvent.change(rows,{target:{value:'其他材料'}})
        assert.equal(rows.value,'项目A|90|100')
      }
      faults.post=()=>Response.json({id:null})
      await click('核对提交结果')
      ui.getByText(/暂未查到申请/)
      assert.deepEqual(sent.slice(1),[{action:'receipt',requestId:sent[0].requestId}])
      delete faults.post
      await click('按原申请重试')
      assert.deepEqual(sent,[sent[0],sent[1],sent[0]])
      ui.getByText('新申请')
    })
  }

  test(label+' · 提交和核对超时后查回新单，迟到响应不能覆盖',async t=>{
    const {ui,sent,faults,click,submit}=await prepare(t)
    t.mock.timers.enable({apis:['setTimeout']})
    const write=Promise.withResolvers<Response>(),lookup=Promise.withResolvers<Response>()
    faults.post=()=>write.promise
    await submit()
    await act(async()=>{t.mock.timers.tick(15000)})
    faults.post=()=>lookup.promise
    await click('核对提交结果')
    await act(async()=>{t.mock.timers.tick(15000)})
    ui.getByText(/核对超时/)
    delete faults.post
    await click('核对提交结果')
    await act(async()=>{
      write.resolve(Response.json({id:'迟到编号'}))
      lookup.resolve(Response.json({id:null}))
    })
    ui.getByText(/已提交复核，申请编号 case2/)
    ui.getByText('新申请')
    assert.equal((ui.getByRole('searchbox') as HTMLInputElement).value,'')
    ui.getByRole('button',{name:/批次-12.*case2/})
    assert.equal(sent.length,3)
    for(const body of sent.slice(1))assert.deepEqual(body,{action:'receipt',requestId:sent[0].requestId})
  })

  test(label+' · 断网后详情核验失败隐藏材料，仍可核对，失权清屏',async t=>{
    t.mock.timers.enable({apis:['setInterval']})
    const {ui,sent,faults,click,submit}=await prepare(t)
    faults.post=faults.original=()=>{throw Error('断线')}
    await submit()
    await act(async()=>{t.mock.timers.tick(5000)})
    assert.equal(ui.queryByRole('dialog'),null)
    faults.post=()=>Response.json({error:{message:'已撤权',code:'FORBIDDEN'}},{status:403})
    await click('核对提交结果')
    ui.getByText('已撤权')
    assert.doesNotMatch(document.body.textContent!,/case1|核对提交结果|批次-12|周同事/)
    assert.deepEqual(sent.slice(1),[{action:'receipt',requestId:sent[0].requestId}])
  })

  test(label+' · 明确输入错误仍可修正，修改后须重新确认',async t=>{
    const {ui,faults,submit}=await prepare(t)
    faults.post=()=>Response.json({error:{message:'请修正输入',code:'WORKFLOW_INPUT'}},{status:400})
    await submit()
    ui.getByText('请修正输入')
    assert.equal(ui.queryByText('核对提交结果'),null)
    fireEvent.change(rejected?ui.getByLabelText(/每行一条/):ui.getByRole('combobox'),{target:{value:rejected?'项目A|1|1':''}})
    if(rejected)assert.ok(!ui.queryByText('确认重提'))
    else assert.ok(ui.getByText('确认'+label).matches(':disabled'))
  })

  test(label+' · 原单出现后续申请也不能代替原键查账',async t=>{
    t.mock.timers.enable({apis:['setInterval']})
    const {ui,sent,faults,click,submit}=await prepare(t)
    faults.post=()=>Response.json({})
    await submit()
    faults.original=()=>Response.json({id:'case1',creator:'owner',state:'withdrawn',next:{id:'其他申请'}})
    await act(async()=>{t.mock.timers.tick(5000)})
    ui.getByText('核对提交结果')
    assert.equal(sent.length,1)
    delete faults.post
    await click('核对提交结果')
    ui.getByText('新申请')
    assert.deepEqual(sent.slice(1),[{action:'receipt',requestId:sent[0].requestId}])
  })

  test(label+' · 新单详情超时只读恢复，迟到结果不覆盖当前单',async t=>{
    const {ui,sent,faults,click,submit}=await prepare(t)
    t.mock.timers.enable({apis:['setTimeout']})
    const late=Promise.withResolvers<Response>()
    faults.detail=()=>late.promise
    await submit()
    await act(async()=>{t.mock.timers.tick(10000)})
    ui.getByText(/新申请详情读取超时/)
    ui.getByText(/已提交复核，申请编号 case2/)
    delete faults.detail
    await click('刷新事项列表')
    await act(async()=>late.resolve(Response.json({}, {status:403})))
    ui.getByText('新申请')
    assert.equal(sent.length,1)
  })

  for(const part of ['list','detail']){
    test(label+' · 编号后读取失败 '+part+' 只读恢复新单',async t=>{
      const {ui,sent,faults,click,submit}=await prepare(t)
      faults[part]=()=>{throw Error('读取中断')}
      await submit()
      assert.match(document.body.textContent!,/申请编号 case2/)
      delete faults[part]
      await click('刷新事项列表')
      ui.getByText('新申请')
      await click(rejected?'查看退回的原申请':'查看改派前的申请')
      ui.getByText('旧版草稿独有内容')
      assert.equal(sent.length,1)
    })
  }
}

test('发起人明确选人并确认才改派，旧材料与旧清单均不由客户端重送',async t=>{
  const {ui,sent}=await renderCase(t,false)
  fireEvent.click(ui.getByText('改派复核人'))
  const submit=ui.getByRole('button',{name:'确认改派'}) as HTMLButtonElement
  fireEvent.change(ui.getByRole('combobox'),{target:{value:'target'}})
  assert.equal(submit.disabled,true)
  fireEvent.click(ui.getByRole('checkbox',{name:/周同事/}))
  fireEvent.click(submit)
  await ui.findByText('查看改派前的申请')
  assert.deepEqual(sent,[{action:'reassign',grantId:'target',id:'case1',state:'working',requestId:sent[0].requestId,confirm:true}])
})

test('退回重提回填原始对账表、展示意见与版本差异，修改字段后须重新确认',async t=>{
  const {ui,sent,form}=await renderCase(t,true)
  fireEvent.click(ui.getByText('修订后重提'))
  ui.getByText('缺少订单更正记录')
  ui.getByText(/流程已从 v1 更新为 v2/)
  ui.getByText('先核对日期')
  const rows=ui.getByLabelText(/每行一条/) as HTMLTextAreaElement
  assert.equal(rows.value,form.rows)
  const judge=ui.getByRole('combobox') as HTMLSelectElement
  assert.equal(judge.value,'')
  fireEvent.change(judge,{target:{value:'target'}})
  await act(async()=>{fireEvent.click(ui.getByText('预览草稿'))})
  const verify=ui.getByRole('checkbox')
  const submit=ui.getByRole('button',{name:'确认重提'}) as HTMLButtonElement
  fireEvent.click(verify)
  assert.equal(submit.disabled,false)
  const updated='项目A|100|100'
  fireEvent.change(rows,{target:{value:updated}})
  assert.ok(!ui.queryByText('确认重提'))
  await act(async()=>{fireEvent.click(ui.getByText('预览草稿'))})
  assert.ok(ui.getByText('确认重提').matches(':disabled'))
  fireEvent.click(ui.getByRole('checkbox'))
  fireEvent.click(ui.getByText('确认重提'))
  await ui.findByText('查看退回的原申请')
  assert.deepEqual(sent,[{action:'revise',id:'case1',previewDigest:'b'.repeat(64),version:2,requestId:sent[0].requestId,grantId:'target',
    confirm:true,input:{...form,rows:updated}}])
})

const originalAgreement={subject:'协议甲',partyA:'甲01',partyB:'乙02',date:'2026-12-12',
  basis:'材料 v1',facts:'已核实两项',terms:'首行\n'+'长'.repeat(1500)+'甲😀末行'}

test('退回协议书 · 七项逐一对照，仅改依据可见，首尾空白按保存口径处理，确认后才重提',async t=>{
  const {ui,sent}=await renderCaseWithForm(t,true,originalAgreement)
  fireEvent.click(ui.getByText('修订后重提'))
  ui.getByText('缺少订单更正记录')
  ui.getByText('本次复核清单 · v2')
  const old=ui.getByText('原申请复核清单 · v1')
  old.focus()
  assert.equal(window.document.activeElement,old)
  fireEvent.click(old)
  ui.getByText('原清单唯一项')
  const region=ui.getByRole('region',{name:'协议书修订对照'})
  assert.match(region.textContent!,/已修改 0 项，未改动 7 项/)
  const edit=(label:string,value:string)=>fireEvent.change(ui.getByLabelText(label),{target:{value}})
  edit('材料与版本','  材料 v1  ')
  assert.equal(region.querySelectorAll('li').length,0)
  edit('材料与版本','  材料 v2  ')
  ui.getByText('材料与版本 · 已修改')
  assert.deepEqual([...region.querySelectorAll('li dd')].map(el=>el.textContent),['材料 v1','材料 v2'])
  edit('材料与版本','材料 v1')
  edit('已核实事实','更正事实')
  ui.getByText('已核实事实 · 已修改')
  assert.equal(region.querySelectorAll('li').length,1)
  fireEvent.change(ui.getByRole('combobox'),{target:{value:'target'}})
  await act(async()=>{fireEvent.click(ui.getByText('预览草稿'))})
  fireEvent.click(ui.getByRole('checkbox'))
  const updated={subject:'协议乙',partyA:'甲03',partyB:'乙04',date:'2026-12-18',basis:'材料 v3',
    facts:'更正事实',terms:originalAgreement.terms.replace('甲😀','乙😄')}
  edit('事项代号',updated.subject)
  edit('甲方代号',updated.partyA)
  edit('乙方代号',updated.partyB)
  edit('拟议日期',updated.date)
  edit('材料与版本',updated.basis)
  edit('拟议条款','')
  ui.getByText('待填写')
  edit('拟议条款',updated.terms)
  assert.equal(region.querySelectorAll('li').length,7)
  const terms=ui.getByText('拟议条款 · 已修改').closest('li')!
  assert.deepEqual([...terms.querySelectorAll('dd')].map(el=>el.textContent),[originalAgreement.terms,updated.terms])
  assert.deepEqual([...terms.querySelectorAll('mark')].map(el=>el.textContent),['甲😀','乙😄'])
  assert.ok(!ui.queryByText('确认重提'))
  await act(async()=>{fireEvent.click(ui.getByText('预览草稿'))})
  const submit=ui.getByRole('button',{name:'确认重提'}) as HTMLButtonElement
  assert.equal(submit.disabled,true)
  assert.equal(sent.length,0)
  fireEvent.click(ui.getByRole('checkbox'))
  fireEvent.click(submit)
  await ui.findByText('查看退回的原申请')
  assert.deepEqual(sent,[{action:'revise',id:'case1',previewDigest:'b'.repeat(64),version:2,requestId:sent[0].requestId,grantId:'target',confirm:true,input:updated}])
})

test('退回协议书 · 缺失字段不从草稿猜测，补填后仍提示无法对照',async t=>{
  const {terms,...partial}=originalAgreement
  const {ui,sent}=await renderCaseWithForm(t,true,partial)
  fireEvent.click(ui.getByText('修订后重提'))
  fireEvent.change(ui.getByLabelText('拟议条款'),{target:{value:terms}})
  ui.getByText('原表单缺少拟议条款，无法对照。')
  assert.equal(ui.queryByText('拟议条款 · 已修改'),null)
  assert.equal(sent.length,0)
})

test('退回协议书 · 无表单时保留早期原稿，只提示重新发起',async t=>{
  const {ui,sent}=await renderCaseWithForm(t,true,null)
  ui.getByText('旧版草稿独有内容')
  ui.getByText(/未保存原始表单/)
  assert.equal(ui.queryByText('修订后重提'),null)
  assert.equal(sent.length,0)
})

test('发起协议书拟稿需指定另一位复核人，断线重试复用同一申请标识',async t=>{
  const sent:Record<string,unknown>[]=[]
  t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
    if(url==='/api/session')return Response.json({name:'申请人',auth:'team',userId:'owner',mode:'offline',csrf:'test'})
    if(url!=='/api/workflows')return Response.json([])
    assert.equal(new Headers(init.headers).get('x-csrf-token'),'test')
    if(init.body){
      sent.push(JSON.parse(String(init.body)))
      if(sent.at(-1)?.action==='preview')return Response.json({version:5,draft:'本人核对正文',digest:'a'.repeat(64),
        reviewer:{userId:'lin',name:'复核人'}})
      if(sent.filter(x=>x.action==='submit').length===1)throw Error('网络中断')
      return Response.json({id:'case'})
    }
    return Response.json({admin:false,userId:'owner',programs:[{key:'agreement',active:{title:'协议草稿',version:5,steps:'核对日期'}}],
      reviewers:[{userId:'owner',name:'本人',grantId:'self'},{userId:'lin',name:'复核人',grantId:'grant'}],cases:[]})
  })
  const data=await initialize()
  const ui=render(createElement(WorkflowsPage,{data,refresh(){}}))
  t.after(()=>{cleanup();clearSession()})
  fireEvent.click(await ui.findByRole('button',{name:'发起'}))
  assert.equal(ui.queryByRole('option',{name:/本人/}),null)
  assert.match(ui.getByRole('dialog').textContent!,/内部讨论主稿.*内部核对附件.*一份草稿/)
  const fill=(name:string,value:string)=>fireEvent.change(ui.getByLabelText(name),{target:{value}})
  fill('事项代号','A');fill('拟议日期','2026-12-12');fill('材料与版本','v1');fill('已核实事实','已收悉')
  fill('甲方代号','甲');fill('乙方代号','乙');fill('拟议条款','讨论稿')
  const preview=ui.getByRole('button',{name:'预览草稿'})as HTMLButtonElement
  assert.equal(preview.disabled,true)
  const choose=(value:string)=>fireEvent.change(ui.getByRole('combobox'),{target:{value}})
  choose('grant')
  fireEvent.click(preview)
  await ui.findByText('本人核对正文')
  assert.equal(sent[0].action,'preview')
  assert.ok(!('requestId' in sent[0]))
  fill('拟议条款','改后')
  assert.equal(ui.queryByText('本人核对正文'),null)
  fireEvent.click(ui.getByText('预览草稿'))
  await ui.findByText('本人核对正文')
  choose('')
  assert.equal(ui.queryByText('本人核对正文'),null)
  choose('grant')
  fireEvent.click(ui.getByText('预览草稿'))
  const submit=await ui.findByText('确认提交复核')
  fireEvent.submit(submit.closest('form')!)
  assert.equal(sent.length,3)
  fireEvent.click(submit)
  await ui.findByRole('alert')
  assert.equal(sent[3].previewDigest,'a'.repeat(64))
  assert.equal(sent[3].action,'submit')
  fireEvent.click(ui.getByText('按原申请重试'))
  await ui.findByText('暂无本人申请或指派给我的复核事项。')
  assert.deepEqual(sent[3],sent[4])
  assert.equal(sent[0].version,5)
  assert.equal(sent[0].grantId,'grant')
})

const revision: WorkflowDetail = {
  id:'current',title:'续签预检',subject:'演示续签-02',kind:'renewal',version:2,creator:'owner',reviewer:'lin',
  state:'pending',created:1,live:true,draft:'本单草稿',steps:[],events:[],
  previous:{id:'prior',reason:'revise'},
  comparison:{previous:{id:'prior',version:1,state:'rejected'},changes:[
    {field:'date',before:'2026-12-12',after:'2026-12-18'},
    {field:'basis',before:'旧材料',after:null},
    {field:'facts',before:'',after:'重新核验'},
    {field:'exception',before:null,after:'待补回执'},
  ]},
}
const other: WorkflowDetail = {
  ...revision,id:'other',subject:'另一事项',draft:'另一事项草稿',previous:undefined,comparison:undefined,
}

async function renderRevision(t:TestContext, readCurrent: () => Response | Promise<Response>, userId = 'owner') {
  t.mock.method(globalThis,'fetch',async(url:string)=>{
    if(url==='/api/session')return Response.json({name:'合成账号',auth:'team',userId,mode:'offline',csrf:'test'})
    if(url==='/api/workflows/current')return readCurrent()
    if(url==='/api/workflows/other')return Response.json(other)
    if(url==='/api/workflows')return Response.json({admin:false,userId,programs:[],reviewers:[],cases:[revision,other]})
    return Response.json([])
  })
  const data=await initialize()
  const ui=render(createElement(WorkflowsPage,{data,refresh(){}}))
  t.after(()=>{cleanup();clearSession()})
  await ui.findByRole('button',{name:'我的事项'})
  await act(async()=>{fireEvent.click(ui.getByRole('button',{name:'我的事项'}))})
  await act(async()=>{fireEvent.click(ui.getByRole('button',{name:/演示续签-02/}))})
  ui.getByRole('dialog')
  return ui
}

test('修订差异展示两版状态与 SOP、字段变更和空值，读取失败后可重新打开',async t=>{
  let detail: WorkflowDetail | undefined = revision
  const ui=await renderRevision(t,()=>detail ? Response.json(detail) : Response.json({}, {status:500}))
  const trigger=ui.getByText('修订差异')
  assert.equal(trigger.tagName,'SUMMARY')
  trigger.focus()
  assert.equal(document.activeElement,trigger)
  fireEvent.click(trigger)
  ui.getByText('前一单 · SOP v1 · 已退回')
  ui.getByText('本单 · SOP v2 · 待接手')
  for (const label of ['记录到期日 · 更正','材料与版本 · 删除','异常或待核事项 · 新增',
    '2026-12-18','空白','待补回执']) ui.getByText(label)
  assert.equal(ui.getAllByText('未填写').length,2)
  assert.equal(ui.queryByText(/事项代号 ·/),null)
  fireEvent.click(ui.getByRole('button',{name:'关闭'}))
  detail=undefined
  fireEvent.click(ui.getByRole('button',{name:/演示续签-02/}))
  await ui.findByText(/请求失败/)
  assert.equal(ui.queryByText('旧材料'),null)
  detail={...revision,comparison:{...revision.comparison!,changes:[]}}
  fireEvent.click(ui.getByRole('button',{name:'重试'}))
  fireEvent.click(await ui.findByRole('button',{name:/演示续签-02/}))
  await ui.findByText('两版的表单字段一致。')
})

async function startPoll(t:TestContext, advanceOnOpen=false) {
  t.mock.timers.enable({apis:['setInterval']})
  const installed=t.mock.method(globalThis,'setInterval')
  const cleared=t.mock.method(globalThis,'clearInterval')
  const active=()=>installed.mock.calls.filter(call=>call.arguments[1]===5000 &&
    !cleared.mock.calls.some(clear=>clear.arguments[0]===call.result))

  let reads=0
  const pending=Promise.withResolvers<Response>()
  // 在 layout effect 内重现 #25 的早推进。此时对话框已打开，但还没有可触发的轮询。
  const open=window.HTMLDialogElement.prototype.showModal
  const modal=t.mock.method(window.HTMLDialogElement.prototype,'showModal',function(this:HTMLDialogElement){
    open.call(this)
    assert.equal(this.open,true)
    assert.equal(reads,1)
    assert.equal(active().length,0)
    if (advanceOnOpen) t.mock.timers.tick(5000)
  },{times:1})
  const ui=await renderRevision(t,()=>++reads===1 ? Response.json(revision) : pending.promise)
  t.after(async()=>{
    // renderRevision 已卸载页面。断言提前失败时也释放未完成的读取。
    await act(async()=>{pending.resolve(Response.json(revision))})
    assert.equal(active().length,0)
  })
  assert.equal(modal.mock.callCount(),1)
  assert.equal(reads,1)
  ui.getByText('旧材料')
  assert.equal(active().length,1,'当前事项应有且只有一个有效的 5000ms 轮询')
  const [poll]=active()
  async function tick(){
    assert.equal(active().length,1)
    assert.equal(active()[0].result,poll.result)
    await act(async()=>{t.mock.timers.tick(5000)})
    assert.equal(reads,2,'首次核验发起读取，挂起期间不能重发')
  }
  await tick()
  ui.getByText('旧材料')
  ui.getByRole('dialog')
  async function reply(response:Response){
    await act(async()=>{pending.resolve(response)})
    assert.equal(response.bodyUsed,true,'应已读取本次响应体，包括迟到的详情')
    assert.equal(reads,2)
  }
  return {ui,tick,reply,active}
}

test('同状态的新详情失去差异时，立即清除旧值并保留本单',async t=>{
  const {ui,reply}=await startPoll(t)
  await reply(Response.json({...revision,comparison:undefined}))
  ui.getByText('暂时无法比较两份表单。')
  ui.getByText('本单草稿')
  assert.equal(ui.queryByText('旧材料'),null)
})

test('详情核验返回 404 后立即隐藏本单和差异，允许重新读取',async t=>{
  const {ui,reply,active}=await startPoll(t)
  await reply(Response.json({}, {status:404}))
  ui.getByText('无法确认访问权限，请重新读取。')
  assert.equal(ui.queryByRole('dialog'),null)
  assert.equal(ui.queryByText('本单草稿'),null)
  assert.equal(ui.queryByText('旧材料'),null)
  assert.equal(active().length,0)
  fireEvent.click(ui.getByRole('button',{name:'重试'}))
  await ui.findByRole('button',{name:'我的事项'})
  assert.equal(ui.queryByRole('dialog'),null)
})

test('先前事项的迟到读回不得替换后打开的事项',async t=>{
  const {ui,reply,active}=await startPoll(t,true)
  await act(async()=>{t.mock.timers.tick(2000)})
  fireEvent.click(ui.getByRole('button',{name:'关闭'}))
  assert.equal(active().length,0)
  await act(async()=>{fireEvent.click(ui.getByRole('button',{name:/另一事项/}))})
  ui.getByText('另一事项草稿')
  assert.equal(active().length,1)
  await reply(Response.json(revision))
  ui.getByText('另一事项草稿')
  assert.equal(ui.queryByText('旧材料'),null)
})

test('权限核验超时后隐藏详情，迟到成功也不能恢复差异',async t=>{
  const {ui,tick,reply,active}=await startPoll(t)
  await tick()
  ui.getByText('无法确认访问权限，请重新读取。')
  assert.equal(ui.queryByRole('dialog'),null)
  assert.equal(active().length,0)
  await reply(Response.json(revision))
  assert.equal(ui.queryByRole('dialog'),null)
  assert.equal(ui.queryByText('旧材料'),null)
})

test('复核人详情没有修订差异和原单入口',async t=>{
  const ui=await renderRevision(t,()=>Response.json({...revision,comparison:undefined,previous:undefined}),'lin')
  ui.getByText('本单草稿')
  assert.equal(ui.queryByText('修订差异'),null)
  assert.equal(ui.queryByText('查看退回的原申请'),null)
})

async function inbox(t:TestContext, faults:{
  list?:()=>Response|Promise<Response>|undefined
  post?:(body:Record<string,unknown>)=>Response|Promise<Response>
  detail?:()=>Response|Promise<Response>
}={}) {
  const assigned={...revision,creator:'lin',reviewer:'owner',previous:undefined,comparison:undefined}
  const rows=[
    {...assigned,id:'claim',kind:'renewal',subject:'续签待接手'},
    {...assigned,id:'working',kind:'agreement',subject:'协议待复核',state:'working'},
    {...revision,id:'return',kind:'attendance',subject:'考勤被退',state:'rejected'},
    {...revision,id:'redirect',kind:'change',subject:'调整失效',needsReviewer:true,live:false},
    {...revision,id:'paused',kind:'travel',subject:'用车暂停',state:'rejected'},
    {...revision,id:'custom',kind:'custom',subject:'自定义已重提',state:'rejected',followup:'revise'},
    {...revision,id:'moved',subject:'已经改派',state:'withdrawn',followup:'reassign'},
    {...revision,id:'waiting',subject:'等对方接手'},
    {...assigned,id:'done',subject:'已复核',state:'approved'},
    {...assigned,id:'sent-back',subject:'我退回的',state:'rejected'},
  ]
  const panel={admin:false,userId:'owner',programs:[{key:'attendance',active:{title:'考勤',version:1,steps:'核对'}}],
    reviewers:[{userId:'lin',name:'同事',grantId:'target'}],cases:rows}
  let offline=false
  const reads:string[]=[]
  const requests=t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
    if(url==='/api/session')return Response.json({name:'合成用户',auth:'team',userId:'owner',mode:'offline',csrf:'test'})
    if(url==='/api/workflows'){
      if(init.body && faults.post)return faults.post(JSON.parse(String(init.body)))
      assert.equal(init.body,undefined)
      if(offline)throw Error('离线')
      return faults.list?.() ?? Response.json(panel)
    }
    if(!url.startsWith('/api/workflows/'))return Response.json([])
    const id=url.split('/').at(-1)!
    reads.push(id)
    return faults.detail?.() ?? Response.json({...rows.find(row=>row.id===id),draft:'核对 '+id})
  })
  const data=await initialize()
  const ui=render(createElement(WorkflowsPage,{data,refresh(){}}))
  t.after(()=>{cleanup();clearSession()})
  await ui.findByRole('button',{name:'我的事项'})
  const click=async(name:string|RegExp)=>act(async()=>{fireEvent.click(ui.getByRole('button',{name}))})
  return {ui,click,reads,panel,data,requests,disconnect:(value:boolean)=>{offline=value}}
}

const decisions={
  claim:[/续签待接手/,'接手复核','claim'],approve:[/协议待复核/,'通过草稿','working'],
  reject:[/协议待复核/,'退回申请','working'],withdraw:[/等对方接手/,'撤回申请','waiting'],
} as const
async function decision(t:TestContext,action:keyof typeof decisions,post:()=>Response|Promise<Response>){
  const writes:unknown[]=[]
  const faults:NonNullable<Parameters<typeof inbox>[1]>={post:body=>{writes.push(body.action);return post()}}
  const desk=await inbox(t,faults)
  t.mock.timers.enable({apis:['setTimeout']})
  const [row,button,id]=decisions[action]
  await desk.click('我的事项')
  await desk.click(row)
  if(id==='working')fireEvent.change(desk.ui.getByLabelText('复核意见'),{target:{value:'中文核对'}})
  await desk.click(button)
  assert.deepEqual(writes,[action])
  return {...desk,writes,faults,id}
}

for(const action of Object.keys(decisions) as (keyof typeof decisions)[]){
  test(action+' 挂起 15 秒后只读刷新，旧状态与迟到回执不能证明结果',async t=>{
    const late=Promise.withResolvers<Response>()
    const {ui,click,id,reads,writes,panel}=await decision(t,action,()=>late.promise)
    await act(async()=>{t.mock.timers.tick(14999)})
    assert.equal(ui.queryByText(/结果待核/),null)
    await act(async()=>{t.mock.timers.tick(1)})
    ui.getByText(/结果待核/)
    assert.equal(ui.queryByRole('dialog'),null)
    await click('刷新原单状态')
    ui.getByText(/当前状态.*(复核中|待接手)/)
    await act(async()=>late.resolve(Response.json({id})))
    ui.getByText(/结果待核/)
    assert.doesNotMatch(ui.container.textContent!,/未执行|已处理|重复提交将核对/)
    panel.cases.find(c=>c.id===id)!.state='rejected'
    await click('刷新原单状态')
    ui.getByText(/当前状态.*已退回/)
    assert.deepEqual(reads,[id,id,id])
    assert.deepEqual(writes,[action])
  })
}
for(const [label,post] of Object.entries({
  断线:()=>{throw Error('offline')},缺号:()=>Response.json({}),错号:()=>Response.json({id:'other'}),
  异常:()=>Response.json({id:'working',error:'异常'}),故障:()=>new Response(null,{status:503}),
})){
  test(label+' 保留待核入口，原单已撤回或失权时清屏',async t=>{
    const {ui,click,writes,panel,reads}=await decision(t,'approve',post)
    ui.getByText(/结果待核/)
    panel.cases=panel.cases.filter(c=>c.id!=='working')
    await click('刷新原单状态')
    ui.getByText(/无法确认访问权限/)
    assert.doesNotMatch(ui.container.textContent!,/working|协议待复核|中文核对|结果待核|已处理/)
    assert.deepEqual(reads,['working'])
    assert.deepEqual(writes,['approve'])
  })
}
test('接手已确认，详情挂起仍保留确认，刷新后可继续复核',async t=>{
  const reply=Promise.withResolvers<Response>()
  const {ui,click,writes,faults,panel}=await decision(t,'claim',()=>reply.promise)
  faults.detail=()=>new Promise(()=>{})
  await act(async()=>reply.resolve(Response.json({id:'claim'})))
  await act(async()=>{t.mock.timers.tick(10000)})
  ui.getByText(/接手已处理/)
  assert.equal(ui.queryByText(/结果待核/),null)
  delete faults.detail
  panel.cases.find(c=>c.id==='claim')!.state='working'
  await click('刷新原单状态')
  ui.getByLabelText('复核意见')
  assert.deepEqual(writes,['claim'])
})
test('明确冲突不误报成功或待核，重读可见抢先处理的状态',async t=>{
  const {ui,click,panel,writes}=await decision(t,'reject',()=>Response.json({error:{code:'WORKFLOW_CHANGED',message:'状态已变化'}},{status:409}))
  ui.getByText(/状态已变化/)
  assert.doesNotMatch(ui.container.textContent!,/已处理|结果待核/)
  panel.cases.find(c=>c.id==='working')!.state='approved'
  await click('重试')
  ui.getByRole('button',{name:/协议待复核.*草稿已通过/})
  assert.deepEqual(writes,['reject'])
})

test('撤回已确认后列表断线，恢复只读原单，保留撤回结果',async t=>{
  const reply=Promise.withResolvers<Response>()
  const {ui,click,writes,panel,disconnect}=await decision(t,'withdraw',()=>reply.promise)
  disconnect(true)
  await act(async()=>reply.resolve(Response.json({id:'waiting'})))
  ui.getByText(/撤回申请已处理/)
  ui.getByText(/暂时无法读取原单/)
  disconnect(false)
  panel.cases.find(c=>c.id==='waiting')!.state='withdrawn'
  await click('刷新原单状态')
  ui.getByRole('button',{name:/等对方接手.*已撤回/})
  assert.deepEqual(writes,['withdraw'])
})
test('原单刷新超时、错号、撤回后详情 404 都不能展示旧材料，迟到详情无效',async t=>{
  const {ui,click,faults,writes}=await decision(t,'reject',()=>Response.json({}))
  const late=Promise.withResolvers<Response>()
  faults.detail=()=>late.promise
  await click('刷新原单状态')
  await act(async()=>{t.mock.timers.tick(10000)})
  ui.getByText(/暂时无法读取原单/)
  faults.detail=()=>Response.json({...revision,id:'other'})
  await click('刷新原单状态')
  ui.getByText(/暂时无法读取原单/)
  faults.detail=()=>new Response(null,{status:404})
  await click('刷新原单状态')
  await act(async()=>late.resolve(Response.json({...revision,id:'working'})))
  ui.getByText(/无法确认访问权限/)
  assert.doesNotMatch(ui.container.textContent!,/working|本单草稿|当前状态|结果待核/)
  assert.deepEqual(writes,['reject'])
})
test('操作明确被拒绝直接清屏，不能再次提交或看到原意见',async t=>{
  const {ui}=await decision(t,'approve',()=>Response.json({error:{code:'WORKFLOW_DENIED',message:'无权操作'}},{status:403}))
  ui.getByText('无权操作')
  assert.doesNotMatch(ui.container.textContent!,/协议待复核|中文核对|已处理|结果待核/)
})

for(const stage of ['首次进入','切页','刷新','打开前重读列表','读取详情','详情错号']){
  test('普通浏览 · '+stage+'失败后清屏，只读重试，迟到结果不能覆盖新页',async t=>{
    const late=Promise.withResolvers<Response>()
    let interrupt=false
    const detail=stage==='读取详情'||stage==='详情错号'
    const {ui,click,reads,panel,data,requests}=await inbox(t,{
      list:()=>interrupt&&!detail?late.promise:undefined,
      detail:()=>interrupt?(stage==='详情错号'?Response.json({...revision,id:'other',draft:'错号材料'}):late.promise)
        :Response.json({...panel.cases[1],draft:'新页材料'}),
    })
    t.mock.timers.enable({apis:['setTimeout']})
    if(stage!=='首次进入'&&stage!=='切页'){
      await click('我的事项')
      fireEvent.change(ui.getByRole('searchbox'),{target:{value:'claim'}})
    }
    interrupt=true
    if(stage==='首次进入'){
      await act(async()=>{ui.rerender(createElement(WorkflowsPage,{data:{...data,session:{...data.session,csrf:'again'}},refresh(){}}))})
    }else await click(stage==='切页'?'我的事项':stage==='刷新'?'刷新':/续签待接手/)
    const count=requests.mock.callCount()
    if(stage!=='详情错号'){
      await act(async()=>{t.mock.timers.tick(9999)})
      assert.equal(ui.queryByRole('alert'),null)
      await act(async()=>{t.mock.timers.tick(1)})
    }
    assert.match(ui.getByRole('alert').textContent!,stage==='详情错号'?/编号不符.*只.*列表/:/读取超时.*只.*列表/)
    assert.equal(ui.queryByRole('searchbox'),null)
    assert.doesNotMatch(ui.container.textContent!,/续签待接手|错号材料/)
    assert.equal(requests.mock.callCount(),count)
    interrupt=false
    await click('重试')
    assert.equal(requests.mock.callCount(),count+1)
    assert.deepEqual(reads,detail?['claim']:[])
    if(stage==='首次进入')await click('我的事项')
    assert.equal((ui.getByRole('searchbox') as HTMLInputElement).value,'')
    await click(/协议待复核/)
    await act(async()=>{late.resolve(Response.json(detail?{...panel.cases[0],draft:'迟到材料'}:{...panel,cases:[]}))})
    ui.getByText('新页材料')
    assert.doesNotMatch(ui.container.textContent!,/迟到材料/)
    await click('关闭')
    ui.getByRole('button',{name:/协议待复核/})
    for(const {arguments:[url,init]} of requests.mock.calls)if(String(url).startsWith('/api/workflows'))assert.equal(init?.method,'GET')
  })
}

test('同名同时间的指派凭编号定位，查找不读详情，刷新、清除和切页不混淆范围',async t=>{
  const {ui,click,panel,reads,disconnect,data}=await inbox(t)
  panel.cases.push({...panel.cases[0],id:'claim-two'})
  await click(/待我处理 4/)
  const cards=()=>ui.getAllByRole('button',{name:/续签待接手/})
  assert.equal(cards().length,2)
  assert.notEqual(cards()[0].textContent,cards()[1].textContent)
  const field=()=>ui.getByRole('searchbox',{name:'申请编号'}) as HTMLInputElement
  const search=(value:string)=>fireEvent.change(field(),{target:{value}})
  search('claim')
  assert.equal(cards().length,2)
  search('  claim-two ')
  assert.equal(cards().length,1)
  ui.getByRole('button',{name:/待我处理 5/})
  assert.deepEqual(reads,[])
  await click(/续签待接手.*claim-two/)
  ui.getByText('核对 claim-two')
  await click('关闭')
  search('waiting')
  ui.getByText(/当前待办中没有匹配的申请编号/)
  assert.deepEqual(reads,['claim-two'])
  await click('清除编号')
  assert.equal(document.activeElement,field())
  assert.equal(cards().length,2)
  search('claim-two')
  panel.cases.pop()
  await click('刷新')
  ui.getByText(/当前待办中没有匹配的申请编号/)
  await click('我的事项')
  assert.equal(field().value,'')
  search('waiting')
  ui.getByRole('button',{name:/等对方接手.*waiting/})
  fireEvent.keyDown(field(),{key:'Escape'})
  assert.equal(field().value,'')
  search('私人编号')
  disconnect(true)
  await click('刷新')
  assert.equal(ui.queryByRole('searchbox'),null)
  disconnect(false)
  await click('重试')
  assert.equal(field().value,'')
  search('旧会话')
  ui.rerender(createElement(WorkflowsPage,{data:{...data,session:{...data.session,csrf:'new'}},refresh(){}}))
  await ui.findByRole('button',{name:'我的事项'})
  await click('我的事项')
  assert.equal(field().value,'')
  assert.deepEqual(reads,['claim-two'])
})

test('六类内审仅归集本人责任，能直达原单并回看全部历史',async t=>{
  const {ui,click,reads}=await inbox(t)
  await click(/待我处理 4/)
  const cases=()=>ui.container.querySelectorAll('.wf-case')
  assert.equal(cases().length,4)
  assert.deepEqual(reads,[])
  for(const [label,id] of [[/续签待接手.*待接手/,'claim'],[/协议待复核.*待复核/,'working'],
    [/调整失效.*待改派/,'redirect'],[/考勤被退.*查看退回意见/,'return']] as const){
    await click(label)
    ui.getByText('核对 '+id)
    if(id==='return')ui.getByText(/未保存原始表单/)
    await click('关闭')
  }
  assert.deepEqual(reads,['claim','working','redirect','return'])
  // 查看意见不改变办理状态。
  ui.getByRole('button',{name:/待我处理 4/})
  await click('我的事项')
  assert.equal(cases().length,10)
  ui.getByRole('button',{name:/考勤被退.*查看退回意见/})
  ui.getByRole('button',{name:/用车暂停.*流程已暂停/})
  ui.getByRole('button',{name:/自定义已重提.*已修订重提/})
  ui.getByRole('button',{name:/已经改派.*已改派/})
})

test('刷新丢失权限证据后隐藏旧列表，恢复后保持筛选并显示空态',async t=>{
  const {ui,click,panel,disconnect}=await inbox(t)
  await click(/待我处理 4/)
  disconnect(true)
  await click('刷新')
  ui.getByRole('alert')
  assert.equal(ui.queryByText('续签待接手'),null)
  panel.cases=[]
  disconnect(false)
  await click('重试')
  ui.getByText('暂无需要你处理的事项。')
  ui.getByRole('button',{name:/待我处理 0/,pressed:true})
  await click('刷新')
  ui.getByText(/已刷新/)
})

test('无可选复核人时退回件提示联系管理员，未决失效件仍能撤回',async t=>{
  const {ui,click,panel}=await inbox(t)
  panel.reviewers=[]
  panel.cases=panel.cases.filter(c=>c.creator==='owner')
  await click('刷新')
  await click(/待我处理 1/)
  assert.equal(ui.queryByText('考勤被退'),null)
  await click(/调整失效.*联系管理员或撤回/)
  ui.getByRole('button',{name:'撤回申请'})
  assert.equal(ui.queryByText('改派复核人'),null)
  await click('关闭')
  await click('我的事项')
  ui.getByRole('button',{name:/考勤被退.*暂无复核人/})
})

test('同一事项重读保留意见，另一窗口处理完成后同步移出待办',async t=>{
  t.mock.timers.enable({apis:['setInterval']})
  const {ui,click,panel}=await inbox(t)
  await click(/待我处理 4/)
  await click(/协议待复核/)
  const opinion=ui.getByLabelText('复核意见')
  fireEvent.change(opinion,{target:{value:'核对中文意见'}})
  await act(async()=>{t.mock.timers.tick(5000)})
  assert.equal((ui.getByLabelText('复核意见') as HTMLTextAreaElement).value,'核对中文意见')
  panel.cases.find(c=>c.id==='working')!.state='approved'
  await act(async()=>{t.mock.timers.tick(5000)})
  assert.equal(ui.queryByLabelText('复核意见'),null)
  await click('关闭')
  ui.getByRole('button',{name:/待我处理 3/,pressed:true})
  assert.equal(ui.queryByText('协议待复核'),null)
})

test('切换会话立即清除前一账号的详情和输入',async t=>{
  const {ui,click,panel,data}=await inbox(t)
  await click(/待我处理 4/)
  await click(/协议待复核/)
  fireEvent.change(ui.getByLabelText('复核意见'),{target:{value:'旧意见'}})
  panel.cases=[]
  panel.userId='other'
  const session={...data.session,userId:'other',csrf:'other-session'}
  ui.rerender(createElement(WorkflowsPage,{data:{...data,session},refresh(){}}))
  assert.equal(ui.queryByRole('dialog'),null)
  assert.equal(ui.queryByText('协议待复核'),null)
  await ui.findByRole('button',{name:/待我处理 0/})
  assert.equal(ui.queryByDisplayValue('旧意见'),null)
})

test('提前打开页面后新收到指派，进入两个列表都会重新核实且读取中不显示旧空态',async t=>{
  const {ui,click,panel}=await inbox(t)
  const [claim]=panel.cases
  panel.cases=[]
  await click('刷新')
  panel.cases=[claim]
  fireEvent.click(ui.getByRole('button',{name:/待我处理 0/}))
  assert.ok(!ui.queryByText('暂无需要你处理的事项。'))
  await ui.findByRole('button',{name:/续签待接手.*待接手/})
  ui.getByRole('button',{name:/待我处理 1/})
  panel.cases=[]
  await click('我的事项')
  ui.getByText('暂无本人申请或指派给我的复核事项。')
  assert.equal(ui.queryByText('续签待接手'),null)
})

test('首次预览丢弃迟到结果，换版与撤权清除正文，保留输入并重新选人',async t=>{
  t.mock.timers.enable({apis:['setInterval']})
  const late=Promise.withResolvers<Response>()
  const renewal=Promise.withResolvers<void>()
  let calls=0,version=1,grantId='old'
  const result=()=>Response.json({version,draft:'待核对正文',digest:'b'.repeat(64),reviewer:{userId:'lin',name:'林'}})
  t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
    if(url==='/api/session')return Response.json({name:'申请人',auth:'team',userId:'owner',mode:'offline',csrf:'test'})
    if(url!=='/api/workflows')return Response.json([])
    if(init.body){
      const body=JSON.parse(String(init.body))
      if(body.action==='submit'){
        version++
        return Response.json({error:{code:'WORKFLOW_CHANGED',message:'流程已更新'}},{status:409})
      }
      if(++calls===1)return late.promise
      if(calls===2)return Response.json({version,draft:'缺少摘要'})
      return result()
    }
    if(grantId==='renewed')await renewal.promise
    return Response.json({admin:false,userId:'owner',programs:[{key:'custom',active:{title:'自定义事项',version,steps:'核对'}}],
      reviewers:[{userId:'lin',name:'林',grantId}],cases:[]})
  })
  const data=await initialize()
  const ui=render(createElement(WorkflowsPage,{data,refresh(){}}))
  t.after(()=>{cleanup();clearSession()})
  fireEvent.click(await ui.findByText('发起'))
  const fill=(name:string,value:string)=>fireEvent.change(ui.getByLabelText(name),{target:{value}})
  fill('事项代号','A');fill('业务日期','2026-12-12');fill('材料与版本','v1');fill('已核实事实','已收悉');fill('待审方案','方案')
  const target=ui.getByRole('combobox') as HTMLSelectElement
  fireEvent.change(target,{target:{value:'old'}})
  fireEvent.click(ui.getByText('预览草稿'))
  fill('待审方案','已修改')
  await act(async()=>late.resolve(result()))
  assert.equal(ui.queryByText('待核对正文'),null)
  fireEvent.click(ui.getByText('预览草稿'))
  await ui.findByRole('alert')
  assert.equal(ui.queryByText('确认提交复核'),null)
  fireEvent.click(ui.getByText('预览草稿'))
  fireEvent.click(await ui.findByText('确认提交复核'))
  await ui.findByText(/流程已更新/)
  assert.equal(ui.queryByText('待核对正文'),null)
  fireEvent.click(ui.getByText('预览草稿'))
  await ui.findByText('本人预览 · v2')
  grantId='renewed'
  await act(async()=>{t.mock.timers.tick(5000)})
  assert.equal(target.value,'old')
  await act(async()=>renewal.resolve())
  await ui.findByText(/流程或复核资格已变化/)
  assert.equal(target.value,'')
  assert.ok(!ui.queryByText('待核对正文'))
  assert.equal(ui.queryByText('确认提交复核'),null)
  assert.ok(ui.getByDisplayValue('已修改'))
  fireEvent.change(target,{target:{value:'renewed'}})
  assert.equal(target.value,'renewed')
  fireEvent.click(ui.getByText('预览草稿'))
  await ui.findByText('待核对正文')
})

async function receiptForm(t:TestContext, respond:(body?:Record<string,unknown>)=>Promise<Response>) {
  const panel={admin:false,userId:'owner',programs:[{key:'custom',active:{title:'方案',version:1,steps:'核对'}}],
    reviewers:[{userId:'lin',name:'林',grantId:'grant'}],cases:[]}
  const sent:Record<string,unknown>[]=[]
  t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
    if(url==='/api/session')return Response.json({name:'申请人',auth:'team',userId:'owner',mode:'offline',csrf:'test'})
    if(url!=='/api/workflows')return Response.json([])
    if(!init.body)return sent.length ? respond() : Response.json(panel)
    const body=JSON.parse(String(init.body))
    if(body.action==='preview')return Response.json({version:1,draft:'待核对正文',digest:'c'.repeat(64),reviewer:{userId:'lin',name:'林'}})
    sent.push(body)
    return respond(body)
  })
  const data=await initialize()
  const ui=render(createElement(WorkflowsPage,{data,refresh(){}}))
  t.after(()=>{cleanup();clearSession()})
  fireEvent.click(await ui.findByText('发起'))
  const fill=(name:string,value:string)=>fireEvent.change(ui.getByLabelText(name),{target:{value}})
  fill('事项代号','A');fill('业务日期','2026-12-12');fill('材料与版本','v1');fill('已核实事实','确认');fill('待审方案','保留材料')
  fireEvent.change(ui.getByRole('combobox'),{target:{value:'grant'}})
  fireEvent.click(ui.getByText('预览草稿'))
  const submit=await ui.findByText('确认提交复核')
  t.mock.timers.enable({apis:['setTimeout']})
  const click=async(name:string)=>act(async()=>{fireEvent.click(ui.getByText(name))})
  const advance=async(ms:number)=>act(async()=>{t.mock.timers.tick(ms)})
  await act(async()=>{fireEvent.click(submit)})
  return {ui,sent,panel,click,advance}
}

test('已确认编号后列表挂起、刷新失败再恢复，迟到列表不能覆盖，始终只提交一次',async t=>{
  const late=Promise.withResolvers<Response>()
  let reads=0
  const {ui,sent,panel,click,advance}=await receiptForm(t,async body=>{
    if(body)return Response.json({id:'case-001'})
    if(++reads===1)return late.promise
    if(reads===2)throw Error('列表中断')
    return Response.json(panel)
  })
  ui.getByText(/已提交复核，申请编号 case-001/)
  await advance(10000)
  ui.getByText(/事项列表读取超时/)
  await click('刷新事项列表')
  ui.getByText(/事项列表读取失败/)
  ui.getByText(/已提交复核，申请编号 case-001/)
  await click('刷新事项列表')
  await act(async()=>late.resolve(Response.json({...panel,cases:[revision]})))
  ui.getByText('暂无本人申请或指派给我的复核事项。')
  ui.getByText(/已提交复核，申请编号 case-001/)
  assert.equal(ui.queryByText(/未知/),null)
  assert.equal(sent.length,1)
  assert.equal(reads,3)
})

test('提交与只读核对超时后保留原键，暂未查到不重发，核到编号后只刷新列表',async t=>{
  const lateSubmit=Promise.withResolvers<Response>(), lateLookup=Promise.withResolvers<Response>()
  let checks=0,reads=0
  const {ui,sent,panel,click,advance}=await receiptForm(t,async body=>{
    if(!body)return ++reads===1 ? Response.json({}, {status:503}) : Response.json(panel)
    if(body.action==='submit')return lateSubmit.promise
    if(++checks===1)return lateLookup.promise
    if(checks===2)throw Error('核对断线')
    if(checks===3)return Response.json({id:null})
    return Response.json({id:'case-002'})
  })
  await advance(15000)
  ui.getByText(/关闭将丢失/)
  await click('核对提交结果')
  await advance(15000)
  ui.getByText(/核对超时/)
  await click('核对提交结果')
  ui.getByText(/暂时无法核对/)
  await click('核对提交结果')
  ui.getByText(/暂未查到申请/)
  assert.ok(ui.getByDisplayValue('保留材料').matches(':disabled'))
  assert.ok(ui.getByText('按原申请重试'))
  await click('核对提交结果')
  ui.getByText(/事项列表读取失败/)
  await click('刷新事项列表')
  await act(async()=>{
    lateLookup.resolve(Response.json({id:null}))
    lateSubmit.resolve(Response.json({id:'迟到编号'}))
  })
  ui.getByText(/已提交复核，申请编号 case-002/)
  assert.equal(ui.queryByRole('dialog'),null)
  assert.equal(reads,2)
  assert.equal(sent.length,5)
  for(const request of sent.slice(1))assert.deepEqual(request,{action:'receipt',requestId:sent[0].requestId})
})

async function settings(t:TestContext,impactPreview=false) {
  const active={title:'现行规则',version:2,steps:'日期\n材料',horizon:45}
  const p={key:'renewal',active,draft:{title:'新版规则',steps:'材料\n日期\n签名',horizon:30},revision:5,
    versions:[active,{...active,version:1,title:'最早规则',steps:'材料'}],inProgress:2}
  const panel={impactPreview,admin:true,userId:'owner',people:[],changes:[],reviewers:[],cases:[],
    programs:[p,{...p,key:'travel'}]}
  const sent:Record<string,unknown>[]=[]
  const io={
    read:async()=>Response.json(panel),
    post:async()=>Response.json({revision:6,version:3}),
  }
  t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
    if(url==='/api/session')return Response.json({name:'管理员',auth:'team',userId:'owner',mode:'offline',csrf:'test'})
    if(url!=='/api/workflows')return Response.json([])
    if(!init.body)return io.read()
    sent.push(JSON.parse(String(init.body)))
    return io.post()
  })
  const data=await initialize()
  const ui=render(createElement(WorkflowsPage,{data,refresh(){}}))
  t.after(()=>{cleanup();clearSession()})
  fireEvent.click(await ui.findByText('流程设置'))
  return {ui,p,panel,io,sent}
}

test('核对按位置展示调序和新增，确认前数量变化即停，重看后双击只写一次',async t=>{
  const {ui,p,sent,io,panel}=await settings(t)
  fireEvent.click(ui.getByText('核对发布影响'))
  const confirm=await ui.findByText('确认发布草稿为 v3')
  const dialog=ui.getByRole('dialog')
  assert.match(dialog.textContent!,/现行规则新版规则变更.*45 天30 天变更.*日期材料变更.*材料日期变更.*签名新增/s)
  assert.match(dialog.textContent!,/退回重提.*2 项在办.*旧预览.*未绑定排程/s)
  p.inProgress++
  fireEvent.click(confirm)
  await ui.findByText(/本次未提交/)
  assert.equal(sent.length,0)
  fireEvent.click(ui.getByText('核对发布影响'))
  const again=await ui.findByText('确认发布草稿为 v3')
  io.post=async()=>{
    Object.assign(p,{revision:6,draft:null,active:{...p.draft,version:3}})
    return Response.json({revision:6,version:3})
  }
  await act(async()=>{fireEvent.click(again);fireEvent.click(again)})
  await ui.findByText(/已发布 v3。 当前为 v3/)
  assert.deepEqual(sent,[{action:'publish',key:'renewal',revision:5,expectedInProgress:3}])
  assert.equal(panel.programs[0].revision,6)
})

test('暂停回执丢失只读核对，不将当前状态归因于本次操作',async t=>{
  const {ui,p,io,sent}=await settings(t)
  fireEvent.click(ui.getByText('核对暂停影响'))
  const button=await ui.findByText('确认暂停发起')
  assert.match(ui.getByRole('dialog').textContent!,/不新增版本.*退回重提均暂停/s)
  io.post=async()=>{
    Object.assign(p,{revision:6,active:null})
    throw Error('中断')
  }
  fireEvent.click(button)
  await ui.findByText(/变更结果未知.*当前未开放/)
  assert.equal(sent.length,1)
  assert.equal(sent[0].action,'pause')
  assert.ok(ui.getByText('核对发布影响'))
})

test('回退从历史复制为新版，确认前修订变化和撤权均不写入',async t=>{
  const {ui,p,panel,sent}=await settings(t)
  Object.assign(p,{draft:null,revision:6})
  await act(async()=>{fireEvent.click(ui.getByText('刷新'))})
  const button=await ui.findByText('核对回退至 v1 的影响')
  await act(async()=>{fireEvent.click(button)})
  const confirm=await ui.findByText('确认以 v1 重新发布为 v3')
  assert.match(ui.getByRole('dialog').textContent!,/最早规则.*移除/s)
  p.revision++
  fireEvent.click(confirm)
  await ui.findByText(/本次未提交/)
  fireEvent.click(ui.getByText('核对回退至 v1 的影响'))
  const again=await ui.findByText('确认以 v1 重新发布为 v3')
  panel.admin=false
  fireEvent.click(again)
  await ui.findByText(/流程管理权限已变化/)
  assert.equal(ui.queryByText('流程设置'),null)
  assert.equal(sent.length,0)
})

test('取消核对并改选后迟到的读取不覆盖新选择',async t=>{
  const {ui,panel,io,sent}=await settings(t)
  let release!:(value:Response)=>void
  io.read=()=>new Promise(resolve=>{release=resolve})
  fireEvent.click(ui.getByText('核对发布影响'))
  fireEvent.click(ui.getByText('取消'))
  fireEvent.change(ui.getByLabelText(/选择技能/),{target:{value:'travel'}})
  await act(async()=>release(Response.json({...panel,admin:false})))
  assert.equal((ui.getByLabelText(/选择技能/) as HTMLSelectElement).value,'travel')
  assert.equal(ui.queryByRole('dialog'),null)
  assert.equal(sent.length,0)
})

test('发布超时且读回失败仅可只读核对，迟到成功不能覆盖最新结果',async t=>{
  const {ui,panel,io,sent}=await settings(t)
  fireEvent.click(ui.getByText('核对发布影响'))
  const button=await ui.findByText('确认发布草稿为 v3')
  t.mock.timers.enable({apis:['setTimeout']})
  let resolve!:(response:Response)=>void
  io.post=async()=>{
    io.read=async()=>{throw Error('断网')}
    return new Promise(done=>{resolve=done})
  }
  await act(async()=>{fireEvent.click(button)})
  await act(async()=>{t.mock.timers.tick(10000)})
  assert.match(ui.getByRole('alert').textContent!,/结果未知/)
  assert.equal(ui.queryByText('核对发布影响'),null)
  io.read=async()=>Response.json(panel)
  await act(async()=>{fireEvent.click(ui.getByText('只读核对流程设置'))})
  await act(async()=>resolve(Response.json({revision:6,version:3})))
  ui.getByText(/已重新读取/)
  assert.equal(ui.queryByText(/已发布 v3/),null)
  assert.equal(sent.length,1)
})

test('A3B · 丢回执只读核对、试走后编辑清空结果、环定位到去向、失权清屏',async t=>{
  const {ui,sent,io}=await settings(t)
  fireEvent.click(ui.getByText('示例 · 合同续签预检'))
  io.post=async()=>{throw Error('断线')}
  fireEvent.click(ui.getByText('保存 SOP 草稿'))
  const lookup=await ui.findByText('核对保存结果')
  io.post=async()=>Response.json({id:sent[0].id,revision:null})
  await act(async()=>{fireEvent.click(lookup)})
  ui.getByText(/未查到匹配回执/)
  io.post=async()=>Response.json({id:sent[0].id,revision:1,spec:decodeSpec(sent[0].spec)})
  await act(async()=>{fireEvent.click(lookup)})
  assert.deepEqual(sent.map(r=>r.action),['saveProcedure','procedureReceipt','procedureReceipt','openProcedure'])
  assert.equal(sent[0].requestId,sent[2].requestId)
  io.post=async()=>Response.json({id:sent[0].id,revision:1,sample:0,path:['D','P'],steps:[],stop:'合成停止原因'})
  await act(async()=>{fireEvent.click(ui.getByText('试走当前用例'))})
  ui.getByText('合成停止原因')
  fireEvent.click(ui.getByRole('button',{name:/W · 判断条件/}))
  fireEvent.change(ui.getByLabelText('判断值'),{target:{value:'15'}})
  assert.equal(ui.queryByText('合成停止原因'),null)
  fireEvent.change(ui.getByLabelText(/^成立去向/),{target:{value:'D'}})
  fireEvent.click(ui.getByText(/形成环/))
  assert.equal((ui.getByText('试走当前用例') as HTMLButtonElement).disabled,true)
  io.post=async()=>Response.json({error:{message:'无权'}},{status:403})
  await act(async()=>{fireEvent.click(ui.getByText('保存 SOP 草稿'))})
  assert.equal(ui.queryByRole('dialog'),null)
  assert.equal(ui.queryByText(/合成停止原因/),null)
})

test('A3B · 空白长文稿可存，重新打开并添加步骤，双人冲突保留本地草稿',async t=>{
  const {ui,sent,io}=await settings(t)
  fireEvent.click(ui.getByText('空白起草'))
  const paragraph='合成工作说明'.repeat(1800)
  fireEvent.change(ui.getByLabelText('SOP 标题'),{target:{value:'测试长文'}})
  fireEvent.change(ui.getByLabelText('段落 t'),{target:{value:paragraph}})
  io.post=async()=>Response.json({id:sent[0].id,revision:1,spec:decodeSpec(sent[0].spec)})
  await act(async()=>{fireEvent.click(ui.getByText('保存 SOP 草稿'))})
  fireEvent.click(ui.getByRole('button',{name:'关闭'}))
  const row={id:sent[0].id,revision:1,title:'测试长文'}
  io.post=async()=>Response.json([row])
  await act(async()=>{fireEvent.click(ui.getByText('打开已保存草稿'))})
  io.post=async()=>Response.json({id:row.id,revision:1,spec:decodeSpec(sent[0].spec),issues:[{at:"",message:"请选择起点"}]})
  await act(async()=>{fireEvent.click(ui.getByText(/测试长文 · 修订/))})
  assert.equal((ui.getByLabelText('段落 t') as HTMLTextAreaElement).value,paragraph)
  fireEvent.click(ui.getByText('从此段添加步骤'))
  fireEvent.change(ui.getByLabelText('结束结果'),{target:{value:'保留本地'}})
  io.post=async()=>sent.at(-1)?.action==='openProcedure'?Response.json({id:row.id,revision:2,spec:decodeSpec(sent[0].spec)}):
    Response.json({error:{message:'已变化'}},{status:409})
  await act(async()=>{fireEvent.click(ui.getByText('保存 SOP 草稿'))})
  assert.deepEqual(Object.keys(sent.at(-2)!).sort(),['action','id','requestId','revision','spec'])
  ui.getByText(/已有新修订/)
  assert.equal((ui.getByLabelText('结束结果') as HTMLTextAreaElement).value,'保留本地')
})

test('A3B · 保存超时后迟到成功不解除未知状态，窗口重获焦点发现撤权立即清屏',async t=>{
  const {ui,sent,io,panel}=await settings(t)
  fireEvent.click(ui.getByText('示例 · 一天考勤差额'))
  const slow=Promise.withResolvers<Response>()
  io.post=()=>slow.promise
  t.mock.timers.enable({apis:['setTimeout']})
  fireEvent.click(ui.getByText('保存 SOP 草稿'))
  await act(async()=>{t.mock.timers.tick(10000)})
  ui.getByText('核对保存结果')
  await act(async()=>{slow.resolve(Response.json({id:sent[0].id,revision:1}))})
  ui.getByText('核对保存结果')
  assert.equal(ui.queryByText(/已保存修订/),null)
  assert.equal(sent.length,1)
  panel.admin=false
  await act(async()=>{window.dispatchEvent(new window.Event('focus'))})
  assert.equal(ui.queryByRole('dialog'),null)
  assert.equal(ui.queryByText(/一天考勤差额/),null)
})

test('A3B · 两人复核逐步选意见，第二步可等待、通过或退回，第一步退回不再前进',async t=>{
  const {ui,sent,io}=await settings(t)
  const spec=structuredClone(examples[1])
  spec.nodes.R[3]='Q'
  spec.nodes.Q=['t','review',['第二人核对'],'A','B']
  let revision=1
  const row={id:'dual',title:spec.title,revision}
  io.post=async()=>Response.json([row])
  await act(async()=>{fireEvent.click(ui.getByText('打开已保存草稿'))})
  io.post=async()=>Response.json({...row,spec})
  await act(async()=>{fireEvent.click(ui.getByText(/一天考勤差额 · 修订/))})
  const opinion=(id:string)=>ui.getByLabelText(new RegExp('步骤 '+id+' 模拟意见')) as HTMLSelectElement
  const change=(id:string,value:string)=>fireEvent.change(opinion(id),{target:{value}})
  async function run(path:string){
    io.post=async()=>sent.at(-1)?.action==='openProcedure'
      ? Response.json({id:row.id,revision,spec:decodeSpec(sent.at(-2)!.spec)})
      : Response.json({id:row.id,revision:++revision})
    await act(async()=>{fireEvent.click(ui.getByText('保存 SOP 草稿'))})
    const saved=decodeSpec(sent.at(-2)!.spec)
    io.post=async()=>Response.json({id:row.id,revision,sample:0,...trial(saved,saved.cases[0])})
    await act(async()=>{fireEvent.click(ui.getByText('试走当前用例'))})
    ui.getByText(path)
  }
  change('R','pass')
  assert.equal(opinion('Q').value,'wait')
  await run('M → Z → R → Q')
  ui.getByText(/Q 等待独立复核人接手/)
  change('Q','pass')
  await run('M → Z → R → Q → A')
  change('Q','return')
  assert.equal(opinion('R').value,'pass')
  await run('M → Z → R → Q → B')
  change('Q','pass')
  change('R','return')
  assert.equal(opinion('Q').value,'pass')
  await run('M → Z → R → B')
})

test('A3C · 仅以读回稿对照，试走不发请求，切例、编辑、冲突另存和撤权清除旧结果',async t=>{
  const {ui,sent,io,panel}=await settings(t)
  const click=(name:string)=>fireEvent.click(ui.getByText(name))
  click('示例 · 合同续签预检')
  assert.equal(ui.queryByText('用当前用例对照试走'),null)
  io.post=async()=>Response.json({id:sent[0].id,revision:1})
  await act(async()=>{click('保存 SOP 草稿')})
  assert.equal(ui.queryByText('用当前用例对照试走'),null)
  const saved=structuredClone(examples[0])
  saved.nodes.W[4]=31
  io.post=async()=>Response.json({id:sent[0].id,revision:1,spec:saved})
  await act(async()=>{click('重新读取保存稿对照')})
  ui.getByText('保存稿 · left 小于或等于 31')
  fireEvent.click(ui.getByRole('button',{name:/W · 判断条件/}))
  const change=(value:string)=>fireEvent.change(ui.getByLabelText('判断值'),{target:{value}})
  change('15')
  const count=sent.length
  click('用当前用例对照试走')
  ui.getByText('D → P → W → I → R')
  ui.getByText('停止原因 · 窗口外')
  assert.equal(sent.length,count)
  fireEvent.change(ui.getByLabelText(/^选择用例/),{target:{value:'1'}})
  assert.equal(ui.queryByText('停止原因 · 窗口外'),null)
  click('用当前用例对照试走')
  ui.getByText('停止原因 · 预检材料已复核')
  change('16')
  assert.equal(ui.queryByText('停止原因 · 预检材料已复核'),null)
  io.post=async()=>sent.at(-1)?.action==='openProcedure'?Response.json({id:sent[0].id,revision:2,spec:saved}):
    Response.json({error:{message:'已变化'}},{status:409})
  await act(async()=>{click('保存 SOP 草稿')})
  ui.getByText('对照最新稿 · 修订 2')
  ui.getByText('编辑稿 · left 小于或等于 16')
  click('用当前用例对照试走')
  click('保留本地为新草稿')
  assert.equal(ui.queryByText('停止原因 · 窗口外'),null)
  assert.equal(ui.queryByText('用当前用例对照试走'),null)
  fireEvent.click(ui.getByRole('button',{name:/W · 判断条件/}))
  assert.equal((ui.getByLabelText('判断值') as HTMLInputElement).value,'16')
  panel.admin=false
  await act(async()=>{window.dispatchEvent(new window.Event('focus'))})
  assert.equal(ui.queryByRole('dialog'),null)
})

test('A3C · 冲突后读回失败仅重读，错误编号不成为基线，撤权后对照和路径消失',async t=>{
  const {ui,sent,io,panel}=await settings(t)
  const click=async(name:string)=>{await act(async()=>{fireEvent.click(ui.getByText(name))})}
  await click('示例 · 合同续签预检')
  io.post=async()=>sent.at(-1)?.action==='openProcedure'?Response.json({id:'other',revision:2,spec:examples[1]}):
    Response.json({error:{message:'已变化'}},{status:409})
  await click('保存 SOP 草稿')
  assert.ok((ui.getByText('保存 SOP 草稿') as HTMLButtonElement).disabled)
  assert.equal(ui.queryByText('用当前用例对照试走'),null)
  io.post=async()=>Response.json({id:sent[0].id,revision:2,spec:examples[0]})
  await click('重新读取保存稿对照')
  await click('用当前用例对照试走')
  assert.equal(ui.getAllByText('D → P → W → I → R').length,2)
  assert.deepEqual(sent.map(r=>r.action),['saveProcedure','openProcedure','openProcedure'])
  panel.admin=false
  await act(async()=>{window.dispatchEvent(new window.Event('focus'))})
  assert.equal(ui.queryByText('对照最新稿 · 修订 2'),null)
  assert.equal(ui.queryByText('D → P → W → I → R'),null)
})

test('A3I · 保存稿按用例显示汇合出口，可回到原步骤，编辑即清空',async t=>{
  const {ui,sent,io}=await settings(t)
  const spec=structuredClone(examples[1])
  spec.nodes.Z[5]='R'
  spec.nodes.R[4]='A'
  delete spec.nodes.E
  delete spec.nodes.B
  spec.cases=[[{actual:480},'return','M Z R A'],[{},'pass','M Z R A'],[{},null,'M Z R'],[{actual:null},null,'M ?actual'],
    [{},'return','M Z R B'],[{},'pass','']]
  const row={id:'shared',title:spec.title,revision:1}
  io.post=async()=>Response.json([row])
  await act(async()=>{fireEvent.click(ui.getByText('打开已保存草稿'))})
  io.post=async()=>Response.json({...row,spec})
  await act(async()=>{fireEvent.click(ui.getByText(/一天考勤差额 · 修订/))})
  const before=sent.length
  fireEvent.click(ui.getByText('核对全部用例（6）'))
  ui.getByText(/已覆盖 5 \/ 5/)
  ui.getByText(/一致 4 · 不同 1 · 未设预期 1/)
  const result=(n:number)=>ui.getByText('调整用例 '+n).parentElement!
  const exits=(n:number)=>Array.from(result(n).querySelectorAll('button'),b=>b.textContent).filter(t=>t?.includes('· 实际'))
  assert.ok(result(1).closest('details')?.open)
  assert.match(result(1).textContent!,/路径一致时仍需核对实际出口/)
  assert.deepEqual(exits(1),['定位步骤 Z · 实际成立 → R','定位步骤 R · 实际退回 → A'])
  assert.deepEqual(exits(2),['定位步骤 Z · 实际不成立 → R','定位步骤 R · 实际通过 → A'])
  assert.deepEqual(exits(3),['定位步骤 Z · 实际不成立 → R'])
  assert.deepEqual(exits(4),[])
  assert.equal(exits(5)[1],'定位步骤 R · 实际退回 → A')
  assert.deepEqual(exits(6),exits(2))
  fireEvent.click(ui.getAllByText('定位步骤 R · 实际通过 → A')[0])
  ui.getByText('步骤 R')
  fireEvent.click(ui.getByText('定位步骤 Z · 实际成立 → R'))
  ui.getByText('步骤 Z')
  fireEvent.change(ui.getByLabelText('判断值'),{target:{value:'15'}})
  assert.equal(ui.queryByText(/仍需核对实际出口/),null)
  assert.equal(sent.length,before)
})

test('A3G · 全覆盖仍先看差异，定位复核，单例修订与新增预期须分别确认',async t=>{
  const {ui,sent,io}=await settings(t)
  const click=(name:string)=>fireEvent.click(ui.getByText(name))
  click('示例 · 一天考勤差额')
  fireEvent.click(ui.getByRole('button',{name:/R · 模拟复核/}))
  fireEvent.change(ui.getByLabelText(/^通过去向/),{target:{value:'B'}})
  fireEvent.change(ui.getByLabelText(/^退回去向/),{target:{value:'A'}})
  click('核对全部用例（5）')
  ui.getByText(/已覆盖 7 \/ 7/)
  ui.getByText(/一致 3 · 不同 2 · 未设预期 0/)
  ui.getByText('原预期 · M → Z → R → B')
  ui.getByText('首个偏离 · 第 4 项，预期 B，实际 A')
  assert.equal(ui.getAllByText(/^调整用例/)[0].textContent,'调整用例 2')
  fireEvent.click(ui.getByRole('button',{name:/Z · 判断条件/}))
  fireEvent.click(ui.getAllByText('检查步骤 R')[0])
  ui.getByText('步骤 R')
  click('调整用例 2')
  click('修订预期路径')
  click('继续 → Z · 判断条件')
  click('不成立 → R · 模拟复核')
  click('退回 → A · 差额已核对')
  click('取消设置')
  ui.getByText(/一致 3 · 不同 2/)
  click('修订预期路径')
  click('继续 → Z · 判断条件')
  click('不成立 → R · 模拟复核')
  click('退回 → A · 差额已核对')
  click('确认用例 2 的预期')
  assert.equal(ui.queryByText(/路径核对 ·/),null)
  click('添加合成用例')
  click('核对全部用例（6）')
  ui.getByText(/一致 4 · 不同 1 · 未设预期 1/)
  click('设置预期路径')
  click('缺少实际（actual）')
  click('上一步')
  click('继续 → Z · 判断条件')
  click('不成立 → R · 模拟复核')
  click('停在此处等待复核')
  click('确认用例 6 的预期')
  assert.equal(sent.length,0)
  io.post=async()=>Response.json({id:sent[0].id,revision:1,spec:decodeSpec(sent[0].spec)})
  await act(async()=>{click('保存 SOP 草稿')})
  const saved=decodeSpec(sent[0].spec)
  assert.deepEqual(saved.cases.map(c=>c[2]),['M Z R','M Z R A','M Z R A','M Z E','M ?actual','M Z R'])
  assert.equal(sent.at(-1)?.action,'openProcedure')
  io.post=async()=>Response.json({id:sent[0].id,revision:1,sample:5,...trial(saved,saved.cases[5])})
  await act(async()=>{click('试走当前用例')})
  ui.getByText('符合原预期')
  click('核对全部用例（6）')
  ui.getByText(/一致 5 · 不同 1 · 未设预期 0/)
})

test('A3D · 本地核对、定位、补例再验，编辑和撤权清除结论',async t=>{
  const {ui,panel,sent}=await settings(t)
  const click=(name:string)=>fireEvent.click(ui.getByText(name))
  click('示例 · 合同续签预检')
  click('核对全部用例（8）')
  ui.getByText(/已覆盖 13 \/ 13/)
  ui.getByText('缺输入（2）')
  ui.getByText('待复核（1）')
  click('调整用例 8')
  assert.equal((ui.getByLabelText(/^选择用例/) as HTMLSelectElement).value,'7')
  fireEvent.click(ui.getByRole('button',{name:/W · 判断条件/}))
  fireEvent.change(ui.getByLabelText('判断值'),{target:{value:'15'}})
  assert.equal(ui.queryByText(/已覆盖 13/),null)
  click('核对全部用例（8）')
  click('定位 R · 通过 → A')
  ui.getByText('步骤 R')
  ui.getByText('定位 A · 结束 · 预检材料已复核')
  click('调整用例 3')
  fireEvent.change(ui.getByLabelText(/^步骤 R 模拟意见/),{target:{value:'pass'}})
  assert.equal(ui.queryByText(/编辑稿 · 已覆盖/),null)
  click('核对全部用例（8）')
  ui.getByText('定位 R · 退回 → B')
  assert.equal(ui.queryByText('定位 R · 通过 → A'),null)
  assert.equal(sent.length,0)
  panel.admin=false
  await act(async()=>{window.dispatchEvent(new window.Event('focus'))})
  assert.equal(ui.queryByRole('dialog'),null)
  assert.equal(ui.queryByText(/编辑稿 · 已覆盖/),null)
})

test('组织调整 · 切换不丢原表，长文可改，换行重算，断线按同一编号核对',async t=>{
  const sent:Array<{action:string;input:{rows:string};requestId:string}>=[]
  t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
    if(url==='/api/session')return Response.json({name:'申请人',auth:'team',userId:'owner',mode:'offline',csrf:'test'})
    if(url!=='/api/workflows')return Response.json([])
    if(init.body){
      const body=JSON.parse(String(init.body))
      sent.push(body)
      if(body.action==='preview')return Response.json({version:1,draft:'双清单预审',digest:'a'.repeat(64),
        reviewer:{userId:'lin',name:'林'}})
      if(body.action==='submit')throw Error('断线')
      return Response.json({id:'case'})
    }
    return Response.json({admin:false,userId:'owner',programs:[{key:'change',active:{title:'调整',version:1,steps:'核对'}}],
      reviewers:[{userId:'lin',name:'林',grantId:'grant'}],cases:[]})
  })
  const data=await initialize()
  const ui=render(createElement(WorkflowsPage,{data,refresh(){}}))
  t.after(()=>{cleanup();clearSession()})
  fireEvent.click(await ui.findByRole('button',{name:'发起'}))
  const fill=(name:string|RegExp,value:string)=>fireEvent.change(ui.getByLabelText(name),{target:{value}})
  fill('事项代号','A');fill('业务日期','2026-12-12');fill('材料与版本','v1');fill('已核实事实','待核')
  fill(/每行一条/,'甲|一|二')
  const toggle=ui.getByLabelText('核对线上与线下两份清单')
  fireEvent.click(toggle)
  const online='B\t1\t甲\t一\t二'
  fill('目标批次','B');fill('线上清单',online);fill('线下清单','长'.repeat(8200))
  fireEvent.change(ui.getByRole('combobox'),{target:{value:'grant'}})
  assert.match(ui.getByRole('alert').textContent!,/超出容量/)
  assert.equal((ui.getByText('预览草稿') as HTMLButtonElement).disabled,true)
  fireEvent.click(toggle)
  assert.ok(ui.getByDisplayValue('甲|一|二'))
  fireEvent.click(toggle)
  assert.equal((ui.getByLabelText('线下清单') as HTMLTextAreaElement).value.length,8200)
  fill('线下清单','B|2|甲|一|二')
  fireEvent.click(ui.getByText('预览草稿'))
  await ui.findByText('双清单预审')
  fill('线下清单',online)
  assert.equal(ui.queryByText('确认提交复核'),null)
  fireEvent.click(ui.getByText('预览草稿'))
  fireEvent.click(await ui.findByText('确认提交复核'))
  fireEvent.click(await ui.findByText('核对提交结果'))
  await ui.findByText(/已提交复核，申请编号/)
  assert.deepEqual(sent.map(x=>x.action),['preview','preview','submit','receipt'])
  assert.equal(sent[1].input.rows,'@change/v1\n'+JSON.stringify(['B',online,online]))
  assert.deepEqual(sent[1].input,sent[2].input)
  assert.equal(sent[2].requestId,sent[3].requestId)
})

test('组织调整 · 修订差异按批次与两侧原文展示，不泄漏传输格式',async t=>{
  const before='@change/v1\n'+JSON.stringify(['B','B|1|甲|一|二','B|2|甲|一|二'])
  const after='@change/v1\n'+JSON.stringify(['B','B|1|甲|一|二','B|1|甲|一|二'])
  const ui=await renderRevision(t,()=>Response.json({...revision,kind:'change',
    comparison:{previous:revision.comparison!.previous,changes:[{field:'rows',before,after}]}}))
  fireEvent.click(ui.getByText('修订差异'))
  for(const label of ['目标批次','线上清单','线下清单'])assert.equal(ui.getAllByText(label).length,2)
  assert.equal(ui.getAllByText('B|1|甲|一|二').length,3)
  assert.ok(ui.getByText('B|2|甲|一|二'))
  assert.doesNotMatch(ui.getByRole('dialog').textContent!,/@change/)
})

test('组织调整 · 退回件重开原样回填，修改清单后重新确认',async t=>{
  const rows='@change/v1\n'+JSON.stringify(['B','B\t1\t甲\t一\t二\n','B|2|甲|一|二'])
  const form={subject:'调整示例',date:'2026-12-12',basis:'v1',facts:'核实',rows}
  const item={...revision,subject:form.subject,kind:'change',state:'rejected',form,previous:undefined,comparison:undefined,
    events:[{at:0,member:'lin',action:'reject',note:'核对原项'}]}
  let calls=0
  t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
    calls++
    if(init.body && JSON.parse(String(init.body)).action==='preview')return Response.json({id:item.id,version:3,
      draft:'调整修订稿',digest:'c'.repeat(64),reviewer:{userId:'lin',name:'林'}})
    if(init.body)return Response.json({error:{code:'FORBIDDEN',message:'已撤权'}},{status:403})
    if(url==='/api/session')return Response.json({name:'申请人',auth:'team',userId:'owner',mode:'offline',csrf:'test'})
    if(url==='/api/workflows/current')return Response.json(item)
    if(url!=='/api/workflows')return Response.json([])
    return Response.json({admin:false,userId:'owner',programs:[{key:'change',active:{title:'调整',version:3,steps:'核对'}}],
      reviewers:[{userId:'lin',name:'林',grantId:'grant'}],cases:[item]})
  })
  const data=await initialize()
  const ui=render(createElement(WorkflowsPage,{data,refresh(){}}))
  t.after(()=>{cleanup();clearSession()})
  fireEvent.click(await ui.findByRole('button',{name:'我的事项'}))
  fireEvent.click(await ui.findByRole('button',{name:/调整示例/}))
  fireEvent.click(await ui.findByText('修订后重提'))
  assert.equal((ui.getByLabelText('线上清单') as HTMLTextAreaElement).value,'B\t1\t甲\t一\t二\n')
  assert.ok(ui.getByDisplayValue('B|2|甲|一|二'))
  fireEvent.change(ui.getByRole('combobox'),{target:{value:'grant'}})
  await act(async()=>{fireEvent.click(ui.getByText('预览草稿'))})
  fireEvent.click(ui.getByLabelText(/我已核对材料/))
  const button=ui.getByText('确认重提') as HTMLButtonElement
  assert.equal(button.disabled,false)
  fireEvent.change(ui.getByLabelText('线下清单'),{target:{value:'B|1|甲|一|二'}})
  assert.ok(!ui.queryByText('确认重提'))
  const region=ui.getByRole('region',{name:'双清单修订对照'})
  const count=calls
  assert.match(region.textContent!,/线下新增/)
  assert.match(region.textContent!,/问题消除.*线下缺项/)
  assert.match(region.textContent!,/移除.*原问题需人工核对/)
  fireEvent.change(ui.getByLabelText('目标批次'),{target:{value:'C'}})
  assert.match(region.textContent!,/目标批次已变更/)
  assert.doesNotMatch(region.textContent!,/问题消除/)
  assert.match(region.textContent!,/批次不符/)
  fireEvent.change(ui.getByLabelText('目标批次'),{target:{value:''}})
  assert.match(ui.getByText(/目标批次须为单行/).textContent!,/无法对照/)
  assert.equal(ui.queryByText(/问题消除/),null)
  fireEvent.change(ui.getByLabelText('目标批次'),{target:{value:'B'}})
  const toggle=ui.getByLabelText('核对线上与线下两份清单')
  fireEvent.click(toggle)
  assert.equal(ui.queryByRole('region',{name:'双清单修订对照'}),null)
  ui.getByText(/三列与双清单无法逐项对照/)
  fireEvent.click(toggle)
  fireEvent.change(ui.getByLabelText('线下清单'),{target:{value:'B|1|甲|一|三'}})
  const current=ui.getByRole('region',{name:'双清单修订对照'})
  assert.match(current.textContent!,/新增问题.*同项异方案/)
  assert.match(current.textContent!,/本次待核 1 项/)
  assert.match(current.textContent!,/线下第1行│ B\|1\|甲\|一\|三/)
  assert.equal(calls,count)
  await act(async()=>{fireEvent.click(ui.getByText('预览草稿'))})
  fireEvent.click(ui.getByLabelText(/我已核对材料/))
  fireEvent.click(ui.getByText('确认重提'))
  await ui.findByText(/已撤权/)
  assert.equal(ui.queryByRole('dialog'),null)
  assert.doesNotMatch(ui.container.textContent!,/双清单修订对照|B\|2\|甲/)
})

async function openImpact(t:TestContext) {
  const config=await settings(t,true)
  const {ui,io}=config
  const click=async(text:string)=>act(async()=>{fireEvent.click(ui.getByText(text))})
  const draft={id:'demo',revision:1,spec:examples[0]}
  io.post=async()=>Response.json([{...draft,title:'保存稿'}])
  await click('打开已保存草稿')
  io.post=async()=>Response.json(draft)
  await click('保存稿 · 修订 1 · demo')
  const ready={id:'demo',revision:1,status:'ready',action:'publish',versions:[1],reviewId:'opaque',current:2,
    target:3,open:true,retainItems:4,stopDeliveries:1,bindings:2,pause:1,remainPaused:1,
    groups:[{version:2,enabled:1,paused:1,pending:0,running:1}]}
  io.post=async()=>Response.json(ready)
  return {...config,click,ready,draft}
}

test('A3F · 保存稿只送动作和版本，重看发现同数变化清空，回退保留稿，编辑即停',async t=>{
  const {ui,click,io,sent,ready}=await openImpact(t)
  await click('预览发布影响')
  ui.getByText(/绑定计划 2 份/)
  ui.getByText(/v2 · 启用 1/)
  const body={action:'procedureImpact',id:'demo',revision:1,kind:'publish'}
  assert.deepEqual(sent.at(-1),body)
  io.post=async()=>Response.json({status:'changed'})
  await click('重新核对影响')
  assert.deepEqual(sent.at(-1),{...body,reviewId:'opaque'})
  ui.getByText(/影响已变化/)
  assert.equal(ui.queryByText(/绑定计划/),null)
  fireEvent.change(ui.getByLabelText('回退来源版本'),{target:{value:'1'}})
  io.post=async()=>Response.json({...ready,action:'rollback',sourceVersion:1})
  await click('预览回退影响')
  ui.getByText(/保留草稿副本/)
  assert.deepEqual(sent.at(-1),{...body,kind:'rollback',version:1})
  fireEvent.change(ui.getByLabelText('SOP 标题'),{target:{value:'修改后须重看'}})
  ui.getByText(/请先保存并核对/)
  assert.equal(ui.queryByText(/绑定计划/),null)
  assert.equal(ui.queryByText('预览发布影响'),null)
})

test('A3F · 取消后迟到结果、断线、无绑定能力和撤权不留旧结果',async t=>{
  const {ui,click,io,ready}=await openImpact(t)
  let release!:(value:Response)=>void
  io.post=()=>new Promise(resolve=>{release=resolve})
  await click('预览发布影响')
  await click('取消核对')
  io.post=async()=>Response.json({...ready,action:'pause',open:false})
  await click('预览暂停影响')
  await act(async()=>release(Response.json(ready)))
  ui.getByText(/拟暂停新提交/)
  io.post=async()=>{throw Error('private')}
  await click('重新核对影响')
  ui.getByText(/无法核对完整影响/)
  assert.equal(ui.queryByText(/绑定计划/),null)
  io.post=async()=>Response.json({status:'unsupported'})
  await click('预览暂停影响')
  ui.getByText(/尚未支持计划绑定/)
  io.post=async()=>Response.json({error:{code:'DENIED',message:'无权'}},{status:403})
  await click('预览发布影响')
  assert.equal(ui.queryByRole('dialog'),null)
  assert.equal(ui.queryByText('流程设置'),null)
})

test('A3F · 预览遇到并发修订，保留本地并重新打开新版',async t=>{
  const {ui,click,io,draft,sent}=await openImpact(t)
  io.post=async()=>sent.at(-1)?.action==='openProcedure'?Response.json({...draft,revision:2}):
    Response.json({error:{code:'WORKFLOW_CHANGED',message:'已变'}},{status:409})
  await click('预览发布影响')
  ui.getByText(/已有新修订/)
  assert.equal(ui.queryByText('预览发布影响'),null)
  await click('放弃本地并打开修订 2')
  ui.getByText('预览发布影响')
  assert.equal(ui.queryByText(/绑定计划/),null)
})

test('A3F · 预览超时后迟到结果无效，拒绝错版回退和不完整响应',async t=>{
  const {ui,click,io,ready}=await openImpact(t)
  let release!:(value:Response)=>void
  io.post=()=>new Promise(resolve=>{release=resolve})
  t.mock.timers.enable({apis:['setTimeout']})
  await click('预览发布影响')
  await act(async()=>{t.mock.timers.tick(10000)})
  await act(async()=>release(Response.json(ready)))
  ui.getByText(/无法核对完整影响/)
  fireEvent.change(ui.getByLabelText('回退来源版本'),{target:{value:'1'}})
  io.post=async()=>Response.json({...ready,action:'rollback',sourceVersion:3})
  await click('预览回退影响')
  ui.getByText(/无法核对完整影响/)
  io.post=async()=>Response.json({...ready,bindings:null})
  await click('预览发布影响')
  ui.getByText(/无法核对完整影响/)
  assert.equal(ui.queryByText(/绑定计划/),null)
})

const approvedText='旧版草稿独有内容\n\n申请编号　case1\n内部复核人　lin\n本次下载仅含草稿。'
async function approvedCase(t:TestContext){
  const {ui,sent,faults}=await renderCaseWithForm(t,false,undefined,true)
  const clicks=t.mock.method(window.HTMLAnchorElement.prototype,'click',()=>{})
  const urls=t.mock.method(URL,'createObjectURL',()=> 'blob:approved')
  const revoke=t.mock.method(URL,'revokeObjectURL',()=>{})
  const download=()=>act(async()=>{fireEvent.click(ui.getByRole('button',{name:/下载草稿/}))})
  return {ui,sent,faults,clicks,urls,revoke,download}
}

for(const [label,body] of Object.entries({
  错误回执:{error:{code:'DENIED'},text:approvedText},缺失:{},空值:{text:''},空白:{text:' \n'},对象:{text:{}},
  错稿:{text:approvedText.replace('旧版','新版')},错单:{text:approvedText.replace('case1','case2')},
  错人:{text:approvedText.replace('lin','zhou')},截断:{text:approvedText.slice(0,-1)},追加:{text:approvedText+'\n'},
})){
  test('下载草稿 · '+label+'不触发下载或误报',async t=>{
    const {ui,sent,faults,clicks,urls,download}=await approvedCase(t)
    faults.post=()=>Response.json(body)
    await download()
    assert.equal(clicks.mock.callCount(),0)
    assert.equal(urls.mock.callCount(),0)
    assert.doesNotMatch(ui.container.textContent!,/已处理|已向浏览器/)
    assert.match(ui.getByRole('alert').textContent!,/未发起下载/)
    assert.deepEqual(sent,[{action:'download',id:'case1'}])
  })
}

test('下载草稿 · 超时后手动重试，迟到结果无效，只交付一次并回收地址',async t=>{
  const {ui,sent,faults,clicks,urls,revoke,download}=await approvedCase(t)
  t.mock.timers.enable({apis:['setTimeout']})
  const late=Promise.withResolvers<Response>()
  faults.post=()=>late.promise
  await download()
  await act(async()=>{t.mock.timers.tick(15000)})
  ui.getByText(/下载超时/)
  assert.equal(sent.length,1)
  faults.post=()=>Response.json({text:approvedText})
  await download()
  await act(async()=>late.resolve(Response.json({text:approvedText})))
  assert.equal(sent.length,2)
  assert.equal(clicks.mock.callCount(),1)
  assert.equal((clicks.mock.calls[0].this as HTMLAnchorElement).download,'内部草稿-case1.txt')
  assert.equal(await (urls.mock.calls[0].arguments[0] as Blob).text(),approvedText)
  ui.getByText(/已向浏览器发起下载/)
  t.mock.timers.tick(1000)
  assert.deepEqual(revoke.mock.calls.map(c=>c.arguments),[['blob:approved']])
})

for(const status of [403,404,500,0]){
  test('下载草稿 · 拒绝或断线 '+status+' 不发文件也不重发',async t=>{
    const {ui,sent,faults,clicks,download}=await approvedCase(t)
    faults.post=()=>{if(!status)throw Error('offline');return Response.json({}, {status})}
    await download()
    assert.equal(clicks.mock.callCount(),0)
    assert.equal(sent.length,1)
    assert.match(ui.container.textContent!,/未发起下载/)
    if(status===403||status===404)assert.equal(ui.queryByRole('dialog'),null)
  })
}

test('下载草稿 · 离开工作台后不交付迟到正文',async t=>{
  const {ui,faults,clicks,urls,download}=await approvedCase(t)
  const late=Promise.withResolvers<Response>()
  faults.post=()=>late.promise
  await download()
  ui.unmount()
  await act(async()=>late.resolve(Response.json({text:approvedText})))
  assert.equal(clicks.mock.callCount(),0)
  assert.equal(urls.mock.callCount(),0)
})

test('下载草稿 · 浏览器发起失败也回收地址，不显示成功',async t=>{
  const {ui,faults,clicks,revoke,download}=await approvedCase(t)
  t.mock.timers.enable({apis:['setTimeout']})
  faults.post=()=>Response.json({text:approvedText})
  clicks.mock.mockImplementation(()=>{throw Error('blocked')})
  await download()
  ui.getByText(/未发起下载/)
  assert.doesNotMatch(ui.container.textContent!,/已向浏览器/)
  t.mock.timers.tick(1000)
  assert.deepEqual(revoke.mock.calls.map(c=>c.arguments),[['blob:approved']])
})

test('A3J · 续签临时补合成快照和布尔值，回退、切例、编辑及失权清空',async t=>{
  const {ui,sent,panel}=await settings(t)
  const click=(label:string)=>fireEvent.click(ui.getByText(label))
  const choose=(value:string)=>fireEvent.change(ui.getByLabelText(/^选择用例/),{target:{value}})
  click('示例 · 合同续签预检')
  choose('6')
  click('逐步试走用例 7')
  const due=ui.getByLabelText('到期日（due） · 合成快照') as HTMLInputElement
  assert.equal(due.type,'date')
  click('补齐并继续模拟')
  ui.getByText('请补齐当前步骤的全部缺项。')
  fireEvent.change(due,{target:{value:'2026-12-31'}})
  click('补齐并继续模拟')
  assert.equal(document.activeElement?.textContent,'R · 模拟独立复核')
  click('模拟退回')
  ui.getByText('B · 模拟结束')
  click('回到上一步重选')
  click('回到上一步重选')
  assert.equal(ui.queryByText('B · 模拟结束'),null)
  assert.equal((ui.getByLabelText('到期日 · 合成快照') as HTMLInputElement).value,'')
  choose('7')
  assert.equal(ui.queryByText('退出本次模拟'),null)
  click('逐步试走用例 8')
  fireEvent.change(ui.getByLabelText('有异常（issue） · 模拟输入'),{target:{value:'false'}})
  click('补齐并继续模拟')
  click('模拟通过')
  ui.getByText('A · 模拟结束')
  fireEvent.change(ui.getByLabelText('SOP 标题'),{target:{value:'合成续签'}})
  assert.equal(ui.queryByText('退出本次模拟'),null)
  click('逐步试走用例 8')
  panel.admin=false
  await act(async()=>{window.dispatchEvent(new window.Event('focus'))})
  assert.equal(ui.queryByRole('dialog'),null)
  assert.equal(sent.length,0)
})

test('A3J · 保存稿逐步补分钟和两级复核，汇合后重选无旧结果，保存不带入模拟值',async t=>{
  const {ui,sent,io}=await settings(t)
  const spec=structuredClone(examples[1])
  spec.nodes.R=['t','review',['初核'],'S','B']
  spec.nodes.S=['t','review',['再核'],'A','A']
  spec.cases=[[{actual:null},{R:'pass',S:'pass'},'M ?actual']]
  const row={id:'guided',title:spec.title,revision:1}
  io.post=async()=>Response.json([row])
  await act(async()=>{fireEvent.click(ui.getByText('打开已保存草稿'))})
  io.post=async()=>Response.json({...row,spec})
  await act(async()=>{fireEvent.click(ui.getByText(/一天考勤差额 · 修订/))})
  const click=(label:string)=>fireEvent.click(ui.getByText(label))
  click('逐步试走用例 1')
  const field=ui.getByLabelText('实际（actual） · 合成快照 · 0–1440 分钟')
  fireEvent.change(field,{target:{value:'1441'}})
  click('补齐并继续模拟')
  ui.getByText(/请核对合成输入「实际」/)
  fireEvent.change(field,{target:{value:'0'}})
  click('补齐并继续模拟')
  ui.getByText('R · 模拟独立复核')
  click('模拟通过')
  ui.getByText('S · 模拟独立复核')
  click('模拟退回')
  ui.getByText(/S · 独立复核人模拟退回 · 再核 → A/)
  click('回到上一步重选')
  click('回到上一步重选')
  click('模拟通过')
  ui.getByText('S · 模拟独立复核')
  assert.equal(ui.queryByText('A · 模拟结束'),null)
  click('回到上一步重选')
  click('模拟退回')
  ui.getByText('B · 模拟结束')
  click('退出本次模拟')
  assert.equal(document.activeElement?.textContent,'逐步试走用例 1')
  assert.equal(sent.length,2)
  fireEvent.change(ui.getByLabelText('SOP 标题'),{target:{value:'合成差额'}})
  io.post=async()=>Response.json({...row,revision:2,spec:{...spec,title:'合成差额'}})
  await act(async()=>{click('保存 SOP 草稿')})
  assert.deepEqual(decodeSpec(sent[2].spec).cases,spec.cases)
})
