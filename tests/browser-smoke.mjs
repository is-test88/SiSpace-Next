// 从当前提交的演示镜像启动一次性团队和 PostgreSQL，不使用主机配置、持久卷或外部模型。
// 由 CI 主机上的 ChromeDriver 创建独立无头会话，所有断言通过 WebDriver 执行。
import {execFileSync, spawn, spawnSync} from 'node:child_process'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {createServer} from 'node:net'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'

const local = 'http://127.0.0.1'
const url = local + ':4317'
// 只请求新进程的空闲端口，不接管主机上已经运行的 WebDriver。
const probe = createServer()
probe.listen(0, '127.0.0.1')
await once(probe, 'listening')
const port = probe.address().port
probe.close()
await once(probe, 'close')
const driverUrl = local + ':' + port
const name = 'sispace-browser-' + randomUUID()
const revision = execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {encoding:'utf8'}).trim()
const image = 'sispace-next-demo:' + revision
const desktop = {width:1600,height:900}
const laptop = {width:1280,height:720}
const element = 'element-6066-11e4-a52e-4f735466cecf'
let session = ''
let stage = '启动隔离演示与 ChromeDriver'
let application, driver

async function waitFor(check, detail) {
  const until = Date.now() + 20000
  do {
    const result = await check()
    if (result) return result
    await delay(100)
  } while (Date.now() < until)
  throw new Error('等待超时 ' + detail)
}

// 错误只报告操作和响应状态，不输出请求正文、页面内容或演示口令。
async function request(path, data, method = data === undefined ? 'GET' : 'POST') {
  const response = await fetch(driverUrl + session + path, {
    method, headers:{'Content-Type':'application/json'}, body:JSON.stringify(data), signal:AbortSignal.timeout(20000),
  })
  if (!response.ok) throw new Error('WebDriver HTTP ' + response.status + ' ' + path.split('/').at(-1))
  return (await response.json()).value
}

async function find(xpath, detail = '目标页面元素') {
  const id = await waitFor(async () => {
    const matches = await request('/elements', {using:'xpath', value:xpath})
    return matches[0]?.[element]
  }, detail)
  return '/element/' + id
}
const click = async xpath => request(await find(xpath) + '/click', {})
const type = async (xpath, text) => request(await find(xpath) + '/value', {text})
const button = label => '//button[normalize-space(.)="' + label + '"]'
const input = '//textarea[@aria-label="输入消息"]'
const search = '//input[@aria-label="搜索会话"]'
const title = '星桥演练日程'
const original = '校验码甲，周四演练。'
const revised = '校验码乙，周五演练。'
const entry = '//article[@aria-label="' + title + '"]'
const second = entry + '[contains(translate(.," ",""),"第2版")]'
const ask = () => type(input, title + '\uE007')
const reply = text => '//div[@role="log"]//article[contains(@class,"reply")]//p[contains(.,"' + text + '")]'

// Check the old replies themselves, including collapsed citations, even when a newer draft has identical text.
async function checkHiddenReplies(indices, oldText) {
  const hidden = await request('/execute/sync',{args:[indices,oldText],script:`
    const replies=document.querySelectorAll('[role="log"] article.reply')
    return arguments[0].every(index=>{
      const row=replies[index]
      return row?.querySelector('.muted')?.textContent.includes('不再展示') &&
        !row.textContent.includes(arguments[1]) && !row.querySelector('.prose, details, button, .draft-result')
    })
  `})
  if (!hidden) throw Error('旧回复的正文、引用或操作入口未清除')
}

async function publish(article,question,classification='ordinary',replace=false,interrupt=false) {
  const task = stage
  stage = task + ' · 打开核对并试查'
  await click(article+button('核对与发布'))
  await click('//dialog//select/option[@value="'+classification+'"]')
  await type('//dialog//label[contains(.,"试查问题")]/input',question)
  await click(button('发布前试查'))
  await find('//dialog//strong[.="现在可引用"]')
  await find('//dialog//strong[.="发布后可引用"]')
  const submit=button(replace?'发布新版':'发布资料')
  if (await request(await find(submit)+'/enabled')) throw Error('新增原文未经确认可发布')
  await click('//dialog//input[@type="checkbox"]')
  stage = task + (interrupt ? ' · 模拟发布回执中断' : ' · 确认发布')
  if (interrupt) await request('/execute/sync',{args:[],script:`
    const original=window.fetch
    window.fetch=async (...args)=>{
      const result=await original(...args)
      if (String(args[0]).endsWith('/knowledge/publish') && result.ok) {
        window.fetch=original
        throw Error('模拟已提交但未收到回执')
      }
      return result
    }`})
  await click(submit)
  if (interrupt) {
    stage = task + ' · 关闭中断弹窗'
    await find('//dialog'+button('核对发布结果'))
    await click(button('暂不发布'))
    stage = task + ' · 从知识库核对原请求'
    await click('//div[p[@role="status" and contains(.,"上次操作尚未取得回执")]]'+button('核对发布结果'))
    // 服务端提交后，查账之前也能看到生效文章。只在回执与可操作的目标资料同时出现时继续。
    stage = task + ' · 核对提交版本与当前生效版本'
    await find(article+'[//p[@role="status" and .="已发布 · 提交版本 1，当前生效第 1 版"]]' +
      '[not(//p[@role="status" and contains(.,"上次操作尚未取得回执")])]' +
      '[not(//button[normalize-space(.)="核对发布结果"])]' +
      '[.//button[normalize-space(.)="撤回" and not(@disabled)]]', '原键回执、待核提示消失和本条撤回操作恢复')
  }
  stage = task + ' · 检查生效资料'
  await find(article+'[contains(.,"当前生效") and not(contains(.,"草稿待核对"))]')
  stage = task
}

async function resize(size) {
  const actual = await request('/window/rect',size)
  if (actual.width !== size.width || actual.height !== size.height) throw new Error('Chrome 窗口尺寸不符')
}

async function verifyLayout() {
  const task = stage
  stage = task + ' · 检查常驻导航和工作区尺寸'
  // 权限复核会暂时卸载整个工作区，不能在两次 WebDriver 调用之间保留存在性判断。
  const result = await waitFor(async () => {
    const state = await request('/execute/sync',{args:[],script:`
      const rail = document.querySelector('aside[aria-label="工作区导航"]')
      const workspace = document.querySelector('main')
      if (!rail || !workspace) {
        const status = document.querySelector('main.boot [role="status"]')
        return status?.textContent === '正在核对访问权限…' ? 'checking' : 'missing'
      }
      const side = rail.getBoundingClientRect()
      const main = workspace.getBoundingClientRect()
      const panels = document.querySelectorAll('.feed, .composer, .admin, .history')
      const valid = side.width > 0 && side.left >= 0 && side.right <= main.left && main.right <= window.innerWidth
        && document.documentElement.scrollWidth <= window.innerWidth
        && [...panels].every(panel => panel.scrollWidth <= panel.clientWidth + 1)
      return valid ? 'ok' : 'overflow'
    `})
    return state === 'checking' ? false : state
  }, '权限复核完成后恢复工作区')
  if (result === 'missing') throw new Error('缺少常驻导航或工作区')
  if (result !== 'ok') throw new Error('常驻导航与工作区重叠或出现横向溢出')
  stage = task
}

// 真实服务完成后只丢弃浏览器回执。跨日用合成 409，避免改变演示数据库和登录时钟。
async function checkInterruptedQuestion(size, question, committed) {
  stage = '中断查账与跨日双稿 ' + size.width
  await resize(size)
  await click(button('新建对话'))
  await request('/execute/sync',{args:[],script:`
    const send = window.fetch
    window.turnChecks = {sends:0, checks:0}
    window.fetch = async (...args) => {
      const counts = window.turnChecks
      if (args[0] === '/api/turns/receipt') counts.checks++
      if (args[0] !== '/api/turns') return send(...args)
      if (++counts.sends === 1) {
        const response = await send(...args)
        if (!response.ok) return response
        await response.json()
        throw Error('合成回执中断')
      }
      return Response.json({error:{code:'CONTEXT_CHANGED',message:'咨询依据变化',
        dateChange:{original:'2040-05-01',current:'2040-05-02'}}},{status:409})
    }`})
  await type(input,question+'\uE007')
  await click(button('核对结果'))
  await find(committed)
  await click(button('新建对话'))
  const prior = '【范围：北区】核对原问题' + size.width
  const next = '保留新的附件摘录' + size.width
  await type(input,prior+'\uE007')
  await find(button('按原日期编辑'))
  await click(button('新建对话'))
  await type(input,next)
  await click('//button[@aria-label="' + prior + '"]')
  await click(button('按原日期编辑'))
  const value = async () => request(await find(input) + '/property/value')
  if (await value() !== '【日期：2040-05-01】' + prior) throw Error('原日期编辑丢失原问题或范围')
  if ('/element/' + (await request('/element/active'))[element] !== await find(input)) throw Error('编辑未聚焦输入框')
  await type(input,'\uE00C')
  await click(button('按今天编辑'))
  if (await value() !== prior) throw Error('按今天编辑固定了日期或改变原问题')
  await click(button('返回新对话草稿'))
  if (await value() !== next) throw Error('新稿丢失')
  await verifyLayout()
  const counts = await request('/execute/sync',{args:[],script:'return window.turnChecks'})
  if (counts.sends !== 2 || counts.checks !== 1) throw Error('核对或切稿触发额外发送')
  await request('/refresh', {})
  await find(input)
}

function cleanup() {
  if (driver) driver.kill('SIGTERM')
  if (application) {
    spawnSync('docker', ['rm', '-f', name], {stdio:'ignore', timeout:10000})
    application.kill('SIGTERM')
  }
}
for (const signal of ['SIGINT','SIGTERM']) process.once(signal, () => {
  cleanup()
  process.exit(1)
})

async function startChrome() {
  stage = '新建桌面浏览器会话并登录'
  const started = await request('/session', {capabilities:{alwaysMatch:{browserName:'chrome',
    'goog:chromeOptions':{
      args:['--headless=new','--disable-dev-shm-usage','--disable-background-networking','--disable-sync',
        '--window-size=' + desktop.width + ',' + desktop.height],
      prefs:{'credentials_enable_service':false,'profile.password_manager_enabled':false},
    },
  }}})
  session = '/session/' + started.sessionId
  await resize(desktop)
}

// node tests/browser-smoke.mjs --private-drafts after build and dsh:install.
// No externally supplied URL, account, model or database. Only this disposable workspace grants drafting.
async function privateDrafts() {
  await import('./fixtures/api-network.mjs')
  const {temporaryWorkspace} = await import('../postgres/temporary.ts')
  const {PgWorkspace} = await import('../postgres/index.ts')
  const {localActor} = await import('../local.ts')
  const {local: endpoint} = await import('./model.ts')
  const {runtimeFor} = await import('../gateway/index.ts')
  const {createApp} = await import('../http.ts')
  const {default:assert} = await import('node:assert/strict')
  const clean = []
  const script = body => request('/execute/sync',{args:[],script:body})
  const refresh = async label => {
    await request('/refresh',{})
    await click('//button[@aria-label="'+label+'"]')
  }
  try {
    const pg = await temporaryWorkspace()
    clean.push(pg.close)
    const model = await endpoint({after:callback => clean.push(callback)},'ok')
    const {answer} = runtimeFor({SISPACE_MESSAGES_URL:model.apiEndpoint,SISPACE_MODEL_KEY_FILE:model.keyFile,
      SISPACE_MODEL:'org/assistant-v2',SISPACE_MODEL_TIMEOUT_MS:'10000'})
    let grant = 'a'
    const db = new PgWorkspace(pg.connection,answer,()=>grant)
    clean.push(()=>db.close())
    await db.createEmployee(localActor,{name:'合成顾问',instructions:'只给本人拟稿'})
    const app = createApp(db,'dsh')
    app.listen(0,'127.0.0.1')
    await once(app,'listening')
    clean.push(()=>{app.closeAllConnections();app.close()})
    const origin = local+':'+app.address().port
    driver = spawn('chromedriver',['--port='+port,'--log-level=OFF'],{stdio:'ignore'})
    await waitFor(()=>request('/status').then(v=>v.ready,()=>false),'驱动')
    await startChrome()
    for (const size of [laptop,desktop]) {
      grant = 'grant-'+size.width
      const baseline = model.requests.length
      const label = '员工拒签，合成样本'+size.width
      const select = button('选作拟稿依据')
      const resume = button('继续改这份稿')
      const confirm = button('确认修改这份稿')
      const create = button('用这些依据拟稿')
      stage = size.width+' 本人消息与长文'
      await resize(size)
      await request('/url',{url:origin})
      await type(input,label+'\uE007')
      await find(select)
      await type(input,'收悉仍有异议。'+'长文'.repeat(180)+'\uE007')
      await find('('+select+')[2]')
      await click(select)
      await click(select)
      await verifyLayout()
      await click(button('回看原文'))
      assert.ok(await script("return document.activeElement.classList.contains('draft-origin')"))
      await click(button('移除'))
      assert.equal(await request(await find(create)+'/enabled'),false)
      await click(button('退出拟稿'))
      assert.equal(model.requests.length,baseline+2)
      stage = size.width+' 明确创建与丢回执'
      await click(select)
      await type(input,'给主管拟稿\uE007')
      await script(`
        const send=window.fetch; window.calls=[]
        window.fetch=async (...args)=>{
          const path=String(args[0])
          if(path.includes('/turns/')) calls.push({path,body:args[1].body})
          const response=await send(...args)
          if(calls.length===1 && path.endsWith('/turns/stream')) {
            await response.text()
            throw Error('合成断流')
          }
          return response
        }`)
      await type(create,'\uE007')
      await click(button('核对结果'))
      await find(resume)
      const calls=await script('return calls')
      assert.equal(calls.length,2)
      assert.ok(calls[1].path.endsWith('/turns/receipt'))
      assert.equal(calls[0].body,calls[1].body)
      assert.equal(model.requests.length,baseline+3)
      assert.doesNotMatch(JSON.stringify(model.requests.at(-1).body),/收悉仍有异议/u)
      stage = size.width+' 两标签同版冲突'
      const first = await request('/window')
      const second = (await request('/window/new',{type:'tab'})).handle
      const activate = handle => request('/window',{handle})
      await activate(second)
      await request('/url',{url:origin})
      await click('//button[@aria-label="'+label+'"]')
      await click(resume)
      await type(input,'第二标签修改')
      // Hold an already confirmed request until the other tab has committed.
      await script(`
        const send=window.fetch
        const gate=new Promise(resolve=>window.releaseDraft=resolve)
        window.fetch=async (...args)=>{
          if(String(args[0]).endsWith('/turns/stream')) await gate
          return send(...args)
        }`)
      await click(confirm)
      await find(button('停止生成'))
      await activate(first)
      await click(resume)
      await type(input,'精简')
      await click(confirm)
      await find('(//div[@class="draft-result"])[2]')
      assert.match(JSON.stringify(model.requests.at(-1).body),/仅作编辑对象/u)
      await activate(second)
      await script('releaseDraft()')
      await find('//*[@role="alert" and contains(.,"已变化")]')
      assert.equal(model.requests.length,baseline+4)
      await request('/window',undefined,'DELETE')
      await activate(first)
      stage = size.width+' 改选、退出与切稿'
      await click(resume)
      await click(select)
      await click(button('移除'))
      await type(input,'重新起草')
      await click(button('确认依据并重拟'))
      await find(resume)
      await checkHiddenReplies([2,3],label)
      const sent=JSON.stringify(model.requests.at(-1).body)
      assert.match(sent,/收悉仍有异议/u)
      assert.doesNotMatch(sent,/员工拒签|仅作编辑对象/u)
      await click(select)
      stage = size.width+' 停止后迟到与原键核对'
      await type(input,'另建一稿')
      await script(`
        const send=window.fetch
        window.fetch=async (...args)=>{
          const response=await send(...args)
          if (!String(args[0]).endsWith('/turns/stream')) return response
          window.fetch=send
          const body=await response.text()
          await new Promise(resolve=>window.releaseLate=resolve)
          return new Response(body,{headers:response.headers})
        }`)
      await click(create)
      await waitFor(()=>script('return !!window.releaseLate'),'已完成但未交付')
      await click(button('停止生成'))
      await script('releaseLate()')
      await find(button('核对结果'))
      assert.equal(await script("return document.querySelectorAll('.draft-result').length"),1)
      await click(button('核对结果'))
      await find('('+resume+')[2]')
      const late=await script('return calls.slice(-2)')
      assert.equal(late[0].body,late[1].body)
      assert.ok(late[1].path.endsWith('/turns/receipt'))
      await click(resume)
      await type(input,'保留修改要求')
      await click(button('切换到这份稿'))
      await type('//dialog//button','\uE00C')
      await waitFor(async()=>!(await script('return !!document.querySelector("dialog[open]")')),'Esc 取消切稿')
      assert.equal(await request(await find(input)+'/property/value'),'保留修改要求')
      await click(button('切换到这份稿'))
      await click(button('清除并切换'))
      assert.equal(await request(await find(input)+'/property/value'),'')
      await click('//summary[contains(.,"查看依据")]')
      await verifyLayout()
      await script("document.body.style.zoom='125%'")
      assert.ok(await script(`
        const submit=document.querySelector('.composer .primary')
        submit.scrollIntoView({block:'center',inline:'center'})
        const r=submit.getBoundingClientRect()
        return r.right<=innerWidth && r.left>=0 && r.bottom<=innerHeight &&
          [...document.querySelectorAll('.composer,.feed,.writing-list')].every(e=>e.scrollWidth<=e.clientWidth+1)
      `))
      await click(button('回看原文'))
      assert.ok(await script("return document.activeElement.classList.contains('draft-origin')"))
      await script("document.body.style.zoom=''")
      await refresh(label)
      await find('('+resume+')[2]')
      grant = ''
      await refresh(label)
      await find('//article[@class="reply"]')
      assert.equal((await request('/elements',{using:'xpath',value:select+' | '+resume})).length,0)
      assert.equal(model.requests.length,baseline+6)
      stage = size.width+' 更正原轮与切会话'
      grant = 'review-'+size.width
      await click(button('新建对话'))
      await type(input,'一组提交 8 份\uE007')
      await find(select)
      await type(input,'更正，一组提交 7 份\uE007')
      await find('//article[normalize-space(.)="更正，一组提交 7 份"]')
      await find('//div[contains(@class,"draft-origin")][contains(.,"更正，一组提交 7 份")]'+select)
      await click(select)
      const review = '//summary[contains(.,"替代第 1 轮同项数量")]'
      await type(review,'\uE007')
      await find('//details[@open]/div[contains(.,"一组提交 8 份")]')
      await find('//details[@open]/div[contains(.,"一组提交 7 份")]')
      await verifyLayout()
      assert.equal(model.requests.length,baseline+8)
      await type(input,'按选材写稿')
      await script(`const sendReview=window.fetch; window.fetch=(...args)=>{
        if(String(args[0]).endsWith('/turns/stream')) window.reviewBody=JSON.parse(args[1].body)
        return sendReview(...args)
      }`)
      await click(create)
      await find(resume)
      const submitted = await script('return window.reviewBody')
      assert.equal(submitted.draft.sources.length,1)
      assert.doesNotMatch(JSON.stringify(submitted),/correction|replaces|一组提交 8 份/u)
      assert.match(JSON.stringify(model.requests.at(-1).body),/第2轮更正，替代第1轮同项数量/u)
      await click(resume)
      await find(review)
      await click('//button[@aria-label="'+label+'"]')
      await find('//article[normalize-space(.)="'+label+'"]')
      assert.equal((await request('/elements',{using:'xpath',value:review})).length,0)
      assert.equal(model.requests.length,baseline+9)
      console.log(size.width+'×'+size.height+' 已核对更正出处、4 次咨询、5 次拟稿、2 次原键读取、1 次版本冲突，合成出站 9 次。')
    }
  } finally {
    for (const close of clean.reverse()) await close()
  }
}

try {
  execFileSync('chromedriver', ['--version'], {stdio:'ignore'})
  if (process.argv[2] === '--private-drafts') await privateDrafts()
  else await demo()
} catch (error) {
  console.error('Chrome 验收失败', stage, error.message)
  process.exitCode = 1
} finally {
  if (session) await request('', undefined, 'DELETE').catch(() => {})
  cleanup()
}

async function demo() {
  // 演示入口只接受与进程监听端口一致的 Host，容器仅向主机回环发布该端口。
  application = spawn('docker', ['run','--pull=never','--rm','--name',name,'--init','--read-only',
    '--cap-drop=ALL','--security-opt=no-new-privileges:true','--log-driver=none',
    '--tmpfs','/tmp:rw,nosuid,nodev,noexec,size=384m,mode=1777',
    '-e','SISPACE_CONTAINER=demo','-p','127.0.0.1:4317:4317',image,'node','server.ts','--demo'],
    {stdio:['ignore','pipe','ignore']})
  let output = ''
  application.stdout.setEncoding('utf8')
  application.stdout.on('data', chunk => { output += chunk })
  driver = spawn('chromedriver', ['--port=' + port,'--log-level=OFF'], {stdio:'ignore'})
  let password = await waitFor(async () => {
    if (application.exitCode !== null || driver.exitCode !== null) throw new Error('启动进程已退出')
    try {
      const status = await request('/status')
      if (status.ready) return output.match(/^north +owner +\S+ +([a-zA-Z0-9_-]{43})$/m)?.[1]
    } catch { /* 等待本机驱动启动 */ }
  }, '服务就绪')
  output = ''
  application.stdout.removeAllListeners('data')
  application.stdout.resume()

  await startChrome()
  await request('/url', {url})
  await type('//input[@name="organization"]', 'north')
  await type('//input[@name="username"]', 'owner')
  await type('//input[@name="password"]', password + '\uE007')
  password = ''

  stage = '桌面新增知识'
  await click(button('管理工作台'))
  await click(button('员工知识库'))
  await click(button('添加知识'))
  await type('//dialog//input', title)
  await type('//dialog//textarea', original)
  await click(button('保存草稿'))
  await find(entry)
  await publish(entry,title,'ordinary',false,true)
  await verifyLayout()

  stage = '文件预览、暂不发布、重开草稿与撤回'
  const folder=mkdtempSync(join(tmpdir(),'sispace-knowledge-'))
  const file=join(folder,'培训安排.txt')
  const imported='//article[@aria-label="培训安排"]'
  try {
    writeFileSync(file,'星河培训周一开班。')
    await click(button('导入文档'))
    await type('//dialog//input[@type="file"]',file)
    await find('//dialog//div[@aria-label="正文预览" and contains(.,"星河培训")]')
    await click(button('保存导入草稿'))
    await click(imported+button('核对与发布'))
    await type('//dialog//label[contains(.,"试查问题")]/input','星河培训\uE004\uE00C')
    await find(imported)
    await request('/refresh',{})
    await click(button('管理工作台'))
    await click(button('员工知识库'))
    await find(imported+'[contains(.,"尚未发布")]')
    await publish(imported,'星河培训')
    await click(imported+button('撤回'))
    await click(button('确认撤回'))
    await find('//p[@role="status" and contains(.,"已撤回")]')
  } finally {rmSync(folder,{recursive:true,force:true})}

  stage = '中文提问与 Enter 发送'
  await click(button('发起对话'))
  await ask()
  await find(reply(original))
  await find('//div[@role="log"]//details[@class="citation"]/p[contains(.,"'+original+'")]')
  // 从持久会话重新进入，避免拿上一屏的临时内容当作验收依据。
  await request('/refresh', {})
  await find(input)

  stage = '笔记本检查长草稿与键盘检索'
  await resize(laptop)
  const draft = '长内容校验'.repeat(100)
  await type(input,draft)
  await verifyLayout()
  // 1280×720 放大到 125% 时的 CSS 视口。扣除窗口边框与工具栏的影响。
  stage = '放大后的长草稿与发送焦点'
  const viewport = () => request('/execute/sync',{args:[],script:'return [innerWidth, innerHeight]'})
  const [width,height] = await viewport()
  await resize({width:laptop.width + 1024 - width, height:laptop.height + 576 - height})
  const [w,h] = await viewport()
  if (w !== 1024 || h !== 576) throw Error('未进入 1024×576 CSS 视口')
  await verifyLayout()
  await type(input,'\uE004\uE004\uE004')
  await verifyLayout()
  if (!await request('/execute/sync',{args:[],script:`
    const send = document.querySelector('.composer .send')
    return send && document.activeElement === send && scrollX === 0
      && [document.querySelector('.composer textarea'),send].every(control => {
        const rect = control.getBoundingClientRect()
        return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight
      })
  `})) throw Error('Tab 到发送后焦点或输入区越界')
  await resize(laptop)
  stage = '笔记本检查长草稿与键盘检索'
  await type(input,'\uE009k\uE000')
  if ('/element/' + (await request('/element/active'))[element] !== await find(search)) throw new Error('搜索快捷键未聚焦')
  if (await request(await find(input) + '/property/value') !== draft) throw new Error('切换焦点后草稿丢失')
  stage = '笔记本切换工作台并确认换版'
  await click(button('管理工作台'))
  await click(button('员工知识库'))
  await click(entry + button('更新版本'))
  await type('//dialog//textarea', '\uE009a\uE000' + revised)
  const confirm = button('保存换版草稿')
  if (await request(await find(confirm) + '/enabled')) throw new Error('未经确认即可换版')
  await click('//dialog//input[@type="checkbox"]')
  await click(confirm)
  await publish(entry,title,'ordinary',true)
  await find(second)
  await verifyLayout()

  stage = '笔记本刷新后用键盘核对历史隐藏与新知识'
  await request('/refresh', {})
  await type(search,title + '\uE007')
  await find(reply('不再展示'))
  await checkHiddenReplies([0],original)
  await click(button('管理工作台'))
  await click(button('员工知识库'))
  await find(second)
  await click(button('发起对话'))
  await ask()
  await find(reply(revised))
  stage = '按原文标注两地同名制度，用实体标识跨名称连接制度与细则'
  await resize(desktop)
  await click(button('管理工作台'))
  await click(button('员工知识库'))
  async function annotate(name, text, scope, from, to, relation, alias) {
    const document = '//article[@aria-label="' + name + '"]'
    await click(button('添加知识'))
    await type('//dialog//input',name)
    await type('//dialog//textarea',text)
    await click(button('保存草稿'))
    await click(document + button('标注事实'))
    if (relation !== 'governedBy') await click('//dialog//select/option[@value="' + relation + '"]')
    await type('//dialog//label[contains(.,"证据原句")]/textarea',text)
    await type('//dialog//label[contains(.,"适用范围")]/input',scope)
    await type('//dialog//label[contains(.,"主体 ·")]/input',from)
    await type('//dialog//label[contains(.,"客体 ·")]/input',to)
    if (alias) await type('//dialog//label[contains(.,"主体别名")]/textarea',alias)
    await click('//dialog//summary[contains(.,"实体标识")]')
    const side = relation === 'governedBy' ? '客体标识' : '主体标识'
    await type('//dialog//label[contains(.,"' + side + '")]/input','travel-policy')
    await click(button('加入清单'))
    await find('//dialog//code[.="travel-policy"]')
    await click('//dialog//input[@type="checkbox"]')
    await click(button('保存标注草稿'))
    await find(document + button('管理标注'))
    await publish(document,'【范围：'+scope+'】'+from,'restricted')
    await find(document + button('管理标注'))
  }
  const north = '北京分公司'
  const east = '上海分公司'
  const premise = scope => scope + '异地参会依据差旅办法执行。'
  const evidence = (scope,item) => scope + '差旅细则要求材料包括' + item + '。'
  for (const [scope,item] of [[north,'会议邀请函'],[east,'参会凭证']]) {
    await annotate(scope + '事项说明',premise(scope),scope,'异地参会','差旅办法','governedBy','外出开会')
    await annotate(scope + '材料清单',evidence(scope,item),scope,'差旅细则',item,'requires')
  }
  stage = '笔记本试查同名制度和对话选择范围'
  const question = '外出开会要准备什么材料？'
  const scoped = '【范围：' + north + '】' + question
  await resize(laptop)
  await click(button('知识图谱'))
  await type('//section[@aria-label="知识图谱"]//input[@type="search"]',question)
  await find(button(east))
  await click(button(north))
  await find('//section[@aria-label="知识图谱"]//p[contains(.,"找到 2 条相关事实")]')
  await find('//section[@aria-label="知识图谱"]//blockquote[.="' + evidence(north,'会议邀请函') + '"]')
  await click('//section[@aria-label="知识图谱"]//button[@aria-label="适用日期"]')
  const date = await request(await find('//dialog//input[@type="date"]') + '/property/value')
  if (!/^\d{4}-\d\d-\d\d$/.test(date)) throw new Error('适用日期未初始化')
  await click(button('填入日期'))
  const filled = await request(await find('//section[@aria-label="知识图谱"]//input[@type="search"]') + '/property/value')
  if (!filled.includes('【日期：' + date + '】') || !filled.includes('【范围：' + north + '】') || !filled.endsWith(question))
    throw new Error('加入日期后原问题或范围丢失')
  await find('//section[@aria-label="知识图谱"]//blockquote[.="' + evidence(north,'会议邀请函') + '"]')
  await verifyLayout()
  await click(button('发起对话'))
  await type(input,question+'\uE007')
  await find(button(east))
  await click(button(north))
  if (await request(await find(input) + '/property/value') !== scoped) throw new Error('范围未补充到原问题')
  await type(input,'\uE007')
  const chain = '//div[@role="log"]//article[@class="reply"][count(.//details[@class="citation"])=2]' +
    [premise(north),evidence(north,'会议邀请函')].map(t => '[.//details[@class="citation"]/p[.="' + t + '"]]').join('')
  await find(chain)
  await verifyLayout()
  await resize(desktop)
  await request('/refresh', {})
  await click('//button[@aria-label="' + scoped + '"]')
  await find(chain)
  await verifyLayout()
  for (const size of [laptop,desktop]) await checkInterruptedQuestion(size,scoped,chain)
  console.log('Chrome 1280×720 和 1600×900 验收通过。常驻导航、长草稿、键盘搜索、中文输入、换版、历史隐藏、实体标识、适用日期、范围选择、两跳引用、丢回执查账与合成跨日双稿已核对。')
}
