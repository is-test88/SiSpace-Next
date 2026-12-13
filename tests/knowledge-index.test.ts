import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {test,type TestContext} from 'node:test'
import type {Answer,AnswerInput,Source} from '../contracts.ts'
import {relations,type Fact} from '../knowledge/ontology.ts'
import {relevant} from '../platform/evidence.ts'
import {Problem} from '../platform/validation.ts'
import {Database} from '../postgres/database.ts'
import {retrieve} from '../postgres/graph.ts'
import {PgWorkspace} from './publication-fixture.ts'
import {testUrl} from './pg-env.ts'

const options = {timeout:20_000}
const profile = {name:'会务顾问',instructions:'合成资料'}
const title = '紫杉会务档案'

async function setup(t: TestContext) {
  const calls: AnswerInput[] = []
  const answer: Answer = async input => {
    calls.push(input)
    return {text:'仅核对合成依据'}
  }
  const url = testUrl()
  let db = new PgWorkspace(url,answer)
  const conn = new Database(url)
  t.after(async () => {await Promise.all([db.close(),conn.close()])})
  const owner = {tenantId:randomUUID(),userId:'owner'}
  const member = {...owner,userId:'member'}
  const {id} = await db.createEmployee(owner,profile)
  await db.shareEmployee(owner,id,member)

  async function reopen() {
    await db.close()
    db = new PgWorkspace(url,answer)
    return db
  }

  async function post(subject: string, relation: string, object: string, fields: Partial<Fact>, employee=id) {
    const quote = subject + relations[relation].label + object + '。'
    const fact = {subject,relation,object,aliases:[],quote,part:1,...fields}
    const {scope,policy} = fields
    const content = [scope,policy?.from,policy?.until,policy?.region,policy?.company,policy?.people,quote].filter(Boolean).join('。')
    const source = await db.addKnowledge(owner,employee,{title,content})
    const [row] = await db.publishGraph(owner,employee,source.id,{version:1,confirmed:true,facts:[fact]})
    return row.id
  }

  const ask = (text:string,conversationId?:string) =>
    db.turn(member,{employeeId:id,text,requestId:randomUUID(),conversationId})

  // 负责人可见的完整原文作为对照。实际提问由获准成员发起，校验错误详情和模型输入。
  async function compareTurn(text: string, conversationId?:string) {
    const all = await db.knowledge(owner,id)
    const before = calls.length
    let expected: Source[]
    try { expected = relevant(text,all) }
    catch (error) {
      if (!(error instanceof Problem)) throw error
      await assert.rejects(ask(text,conversationId),(actual:unknown) => {
        assert.ok(actual instanceof Problem)
        assert.equal(actual.message,error.message,text)
        assert.deepEqual({...actual},{...error},text)
        return true
      })
      assert.equal(calls.length,before,text)
      return null
    }
    const result = await ask(text,conversationId)
    assert.equal(calls.length,before+1,text)
    assert.deepEqual(calls[before].sources,expected,text)
    assert.deepEqual(result.messages.at(-1)?.sources,expected,text)
    assert.ok(expected.every(row => Object.keys(row).sort().join(',') === 'content,id,title'))
    return result
  }
  async function compare(text: string) {
    const result = await compareTurn(text)
    return result ? result.messages.at(-1)!.sources.map(row=>row.id) : null
  }
  return {db,conn,owner,member,id,post,compare,compareTurn,ask,reopen,calls}
}

test('PostgreSQL / 续签原文换版和重新授权后只取新版，撤回桥接段后仍可直接核对独立条款', options, async t => {
  const {db,owner,member,id,post,compare,compareTurn,ask,reopen,calls} = await setup(t)
  const scope = '星槐服务'
  const policy = {region:'西区',company:'雾松服务',slot:'contract-term'}
  const bridge = await post('续签预检','governedBy','续签核对办法',{scope,objectId:'renew-check'})
  const old = await post('续签核对办法','contractTerm','纸质合同截止日',
    {scope,subjectId:'renew-check',policy:{...policy,until:'2026-05-31'}})
  const termQuestion = '以哪个合同期限为准？'
  const context = (date:string) => `【日期：${date}】【范围：${scope}】【地区：西区】`
  const oldQuestion = context('2026-05-31')+'【主体：雾松服务】续签预检'+termQuestion
  const newContext = context('2026-06-01')+'【主体：雾松服务】'
  const newQuestion = newContext+'续签预检'+termQuestion
  const missingCompany = context('2026-06-01')+'续签预检'+termQuestion
  const directQuestion = newContext+'续签核对办法'+termQuestion
  const assertSources = (expected:string[]) => assert.deepEqual(calls.at(-1)?.sources.map(s=>s.id),expected)
  const absent = {status:404}

  const first = await compareTurn(oldQuestion)
  assert.ok(first)
  assertSources([bridge,old])
  await compareTurn(oldQuestion,first.id)
  assertSources([bridge,old])
  assert.equal(calls[1].history.length,2)

  await db.unshareEmployee(owner,id,member)
  assert.deepEqual(await db.members(owner,id),[])
  await assert.rejects(ask(newQuestion),absent)
  await assert.rejects(db.history(member,first.id),absent)
  const quote = '续签核对办法核对合同期限签署回执截止日。'
  const content = `${scope}。西区。雾松服务。2026-06-01。${quote}`
  const [replacement] = await db.replaceKnowledge(owner,id,old,'续签核对办法六月版',{content})
  const [current] = await db.publishGraph(owner,id,replacement.id,{version:1,confirmed:true,facts:[{
    part:1,subject:'续签核对办法',relation:'contractTerm',object:'签署回执截止日',aliases:[],quote,
    scope,subjectId:'renew-check',policy:{...policy,from:'2026-06-01'},
  }]})
  assert.notEqual(current.id,old)
  const currentCorpus = await db.knowledge(owner,id)
  assert.deepEqual(currentCorpus.map(s=>s.id).sort(),[bridge,current.id].sort())
  await assert.rejects(ask(newQuestion),absent)
  assert.equal(calls.length,2)
  await db.shareEmployee(owner,id,member)
  await assert.rejects(ask(newQuestion,first.id),absent)
  await assert.rejects(db.history(member,first.id),absent)
  await assert.rejects(db.knowledge(member,id),absent)
  await assert.rejects(db.turn({...member,tenantId:randomUUID()},
    {employeeId:id,text:newQuestion,requestId:randomUUID()}),absent)
  assert.throws(()=>relevant(missingCompany,currentCorpus),
    {code:'KNOWLEDGE_AMBIGUOUS',choice:{field:'主体',values:['雾松服务']}})
  assert.equal(await compare(missingCompany),null)
  assert.equal(calls.length,2)

  const fresh = await compareTurn(newQuestion)
  assert.ok(fresh)
  assert.notEqual(fresh.id,first.id)
  assertSources([bridge,current.id])
  assert.deepEqual(calls[2].history,[])
  assert.equal(await compare(oldQuestion),null)
  assert.equal(calls.length,3)

  await db.revokeKnowledge(owner,id,bridge)
  const remaining = await db.knowledge(owner,id)
  assert.throws(()=>relevant(newQuestion,remaining),
    {code:'KNOWLEDGE_AMBIGUOUS',message:/没有完整的有效依据/})
  assert.equal(await compare(newQuestion),null)
  assert.equal(calls.length,3)
  assert.equal((await db.history(member,fresh.id)).messages[1].redacted,true)
  assert.deepEqual(await compare(directQuestion),[current.id])
  const restarted = await reopen()
  assert.deepEqual((await restarted.knowledge(owner,id)).map(s=>s.id),[current.id])
  assert.equal(await compare(newQuestion),null)
  assert.equal((await restarted.history(member,fresh.id)).messages[1].redacted,true)
  await assert.rejects(restarted.history(member,first.id),absent)
  assert.equal(calls.length,4)
  assert.deepEqual(await compare(directQuestion),[current.id])
  assert.deepEqual(calls.map(c=>c.sources.map(s=>s.id)),[
    [bridge,old],[bridge,old],[bridge,current.id],[current.id],[current.id],
  ])
})

test('PostgreSQL / 名称变更后按实体标识补齐证据，按类型、范围和员工隔离，不联接无标识的同名节点', options, async t => {
  const {db,owner,id,post,compare} = await setup(t)
  const policy = 'travel-a'
  const rule = await post('异地参会','governedBy','出席细则',{objectId:policy,aliases:['银杉会务']})
  const proof = await post('报销新规','requires','邀请函',{subjectId:policy,aliases:['青松报账']})
  const except = await post('差旅指引','excepts','视频参会',{subjectId:policy})
  const link = await post('现场管理办法','follows','旧登记流程',{subjectId:policy,objectId:'meeting-flow'})
  const role = await post('参会申请','handledBy','财务专员',{subjectId:'meeting-flow'})
  await post('出席细则','requires','同名不带标识的材料',{})
  await post('出席细则','requires','同名不同标识的材料',{subjectId:'travel-b'})
  await post('其他流程','handledBy','名称干扰岗',{subjectId:policy})
  await post('外地规则','requires','跨范围材料',{subjectId:policy,scope:'海岛分公司'})
  await post('外部规则','requires','跨员工材料',{subjectId:policy},(await db.createEmployee(owner,profile)).id)

  assert.deepEqual(await compare('银杉会务需要哪些材料？'),[rule,proof])
  assert.deepEqual(await compare('视频参会时银杉会务需要哪些材料？'),[rule,proof,except])
  // 两个入口的出边都需要再取一次流程，不能根据直接命中的材料或旧称补猜经办人。
  for (const text of ['青松报账找谁？','【实体：travel-a】出席细则找谁？']) {
    const got = await compare(text)
    assert.ok(got?.includes(link) && got.includes(role),text)
  }
  for (const text of ['异地参会依据哪项制度？','旧登记流程找谁？','出席细则要哪些材料？',
    '【实体：travel-b】出席细则要哪些材料？','报销新规有哪些例外？','银杉会务找谁？']) await compare(text)
  await db.revokeKnowledge(owner,id,link)
  assert.ok(!(await compare('青松报账找谁？'))?.includes(role))
})

test('PostgreSQL / 版本互斥按完整主体查找，条件、优先级和澄清结果与授权全集一致', options, async t => {
  const {post,compare} = await setup(t)
  const subjectId = 'car-rules'
  const common = {region:'北京',company:'甲公司',people:'正式员工',slot:'receipt'}
  const old = await post('租车规定','requires','纸质证明',{subjectId,policy:{...common,until:'2026-05-31',priority:1}})
  const fresh = await post('车辆指引','requires','电子凭证',{subjectId,policy:{...common,from:'2026-05-01',priority:2}})
  const limits = '【地区：北京】【主体：甲公司】【人员：正式员工】'
  const ask = '租车规定要求什么材料？'
  for (const text of [ask,'【地区：北京】'+ask,'【地区：北京】【主体：甲公司】'+ask,
    '【地区：广州】'+ask,limits+'纸质证明',limits+'【日期：2026-05-10】纸质证明']) await compare(text)
  assert.deepEqual(await compare('【日期：2026-04-30】'+limits+ask),[old])
  const chosen = await compare('【日期：2026-05-01】'+limits+ask)
  assert.ok(chosen?.includes(fresh) && !chosen.includes(old))
  await post('车辆指引','requires','现场凭证',{subjectId,policy:{...common,from:'2026-05-01',priority:2}})
  assert.equal(await compare('【日期：2026-05-01】'+limits+ask),null)
  // 问题只包含旧事实的别名。第二条既没有该别名，也没有实体标识，仍需查同一主体的互斥事实。
  const prior = await post('报到流程','handledBy','会务岗',{aliases:['迎宾登记'],policy:{slot:'host',priority:1}})
  await post('报到流程','handledBy','服务岗',{policy:{slot:'host',priority:2}})
  assert.ok(!(await compare('迎宾登记找谁？'))?.includes(prior))
})

test('PostgreSQL / 多个实体共用别名或旧称时，跨关系查找也须先消歧', options, async t => {
  const {post,compare} = await setup(t)
  const expected = new Map<string,string>()
  for (const [name,subjectId,document] of [['甲','travel-a','邀请单'],['乙','travel-b','车票']]) {
    await post(name+'手册','appliesTo',name+'组员工',{subjectId,aliases:['差旅规定']})
    await post(name+'组会务','governedBy','旧规',{objectId:subjectId})
    expected.set(subjectId,await post('会议'+name+'办法','requires',document,{subjectId}))
  }
  for (const text of ['差旅规定需要哪些材料？','旧规需要哪些材料？']) {
    assert.equal(await compare(text),null)
    for (const [id,document] of expected) assert.deepEqual(await compare('【实体：'+id+'】'+text),[document])
  }
})

test('PostgreSQL / 旧名定位当前有效资料，映射只进入撤回依赖，不把失效条款送出', options, async t => {
  const {conn,db,owner,member,id,post,compare} = await setup(t)
  const subjectId = 'meetings'
  const former = await post('青峰守则','requires','旧回执',{subjectId,aliases:['北山报账'],policy:{until:'2026-01-31'}})
  const current = await post('青峰管理规定','requires','新邀请函',{subjectId,policy:{from:'2026-02-01'}})
  const text = '【日期：2026-02-01】北山报账需要哪些材料？'
  assert.deepEqual(await compare(text),[current])
  const thread = await db.turn(member,{employeeId:id,requestId:randomUUID(),text})
  await conn.run(member,'history',async sql => {
    const {rows} = await sql.query('SELECT direct,dependencies FROM answers WHERE chat=$1',[thread.id])
    assert.deepEqual(rows[0].direct,[current])
    assert.deepEqual(rows[0].dependencies.toSorted(),[former,current].sort())
  })
  await db.revokeKnowledge(owner,id,former)
  assert.equal((await db.history(member,thread.id)).messages[1].redacted,true)
  assert.deepEqual(await compare('【日期：2026-02-01】青峰管理规定需要哪些材料？'),[current])
})

test('PostgreSQL / 关键词回退排除限定段落，未指定标识的出边键不变', options, async t => {
  const {db,conn,owner,member,id,post,compare} = await setup(t)
  const plain = await post('云杉办法','requires','普通清单',{})
  await post('橡树办法','requires','当地清单',{policy:{region:'北京'}})
  await post('红松办法','requires','主管清单',{subjectId:'pine'})
  await post('梧桐办法','requires','受限清单',{objectId:'tree'})
  await post('枫叶办法','requires','北区清单',{scope:'北区'})
  const mixed = await db.addKnowledge(owner,id,{title,content:'冷杉办法要求预订单。冷杉办法要求座位表。'})
  await db.publishGraph(owner,id,mixed.id,{version:1,confirmed:true,facts:[
    {part:1,subject:'冷杉办法',relation:'requires',object:'预订单',aliases:[],quote:'冷杉办法要求预订单。'},
    {part:1,subject:'冷杉办法',relation:'requires',object:'座位表',aliases:[],quote:'冷杉办法要求座位表。',objectId:'seating'},
  ]})
  const unmarked = await db.addKnowledge(owner,id,{title,content:'仅按标题查询'})
  assert.deepEqual(await compare(title),[unmarked.id,plain])
  const oldKey = 'n' + createHash('sha256').update('制度\0云杉办法').digest('hex')
  await conn.run(member,'turn', async sql => {
    const found = await sql.query("SELECT token FROM knowledge_keys WHERE source=$1 AND token LIKE 'n%'",[plain])
    assert.deepEqual(found.rows,[{token:oldKey}])
  })
})

test('PostgreSQL / 超长问题按键分批查询，不扫描图谱，跨批及补充平面字符仍能召回', options, async t => {
  const {conn,member,id,post,compare} = await setup(t)
  const alias = '𠀀星云会务入口'
  const source = await post('旧城参访','governedBy','外勤要求',{aliases:[alias],objectId:'visit'})
  const proof = await post('出行规则','requires','参访函',{subjectId:'visit'})
  const filler = Array.from({length:1100},(_,i)=>String.fromCodePoint(0x6000+i)).join('')
  const query = filler.slice(0,1021) + alias + filler.slice(1021) + '要带什么材料？'
  assert.deepEqual(await compare(query),[source,proof])
  await conn.run(member,'turn',async sql => {
    const batches: number[] = []
    const watched = new Proxy(sql,{get(target,property) {
      if (property !== 'query') return Reflect.get(target,property)
      return (statement:string,args:unknown[]) => {
        if (statement.includes('knowledge_keys')) {
          const keys = args[1] as string[]
          if (keys[0].startsWith('m')) batches.push(keys.length)
        }
        return target.query(statement,args)
      }
    }})
    const rows = await retrieve(watched,id,query)
    assert.deepEqual(rows.map(row=>row.id),[source,proof])
    assert.ok(batches.length > 1 && batches.every(n => n <= 6144))
  })
})

test('PostgreSQL / 普通原文及确认关系正逆序均不以责任问法补来源', options, async t => {
  const rows = [
    ['培训','学习专员','研修','内部课程'],
    ['调休','排班专员','补休','加班换休'],
    ['续签','合同窗口','续约','劳动协议续订'],
    ['报销','财务团队','费用报支','票款结算'],
    ['离职','交接专员','离司','终止任职'],
    ['入职','招聘团队','报到手续','新人登记'],
    ['差旅','行政中心','出差','公务旅行'],
  ]
  for (const order of [rows,rows.toReversed()]) {
    const {db,owner,id,compare} = await setup(t)
    const docs = []
    for (const [subject,object,term,alias] of order) {
      const quote = subject + '负责角色' + object + '。'
      const doc = await db.addKnowledge(owner,id,{title:subject,content:quote + '服务部门受理后办理审批并处理。'})
      docs.push({subject,object,term,alias,quote,doc})
      if (docs.length === 1) assert.deepEqual(await compare('门卡丢失由谁负责？'),[])
    }
    for (const confirmed of [false,true]) {
      if (confirmed) for (const item of docs) {
        const {subject,object,alias,quote,doc} = item
        const [published] = await db.publishGraph(owner,id,doc.id,{version:1,confirmed:true,facts:[
          {subject,relation:'handledBy',object,aliases:[alias],quote,part:1},
        ]})
        item.doc = published
      }
      for (const suffix of ['由谁负责？','，谁是负责人？','由谁来负责处理？','由哪个部门负责办理？','请问哪位同事负责？','，负责的是谁？']) {
        assert.deepEqual(await compare('合同查询' + suffix),[],suffix)
        assert.deepEqual(await compare('门卡丢失' + suffix),[],suffix)
        assert.deepEqual(await compare('培训' + suffix),[docs.find(item=>item.subject==='培训')!.doc.id],suffix)
      }
      assert.deepEqual(await compare('合同窗口由谁负责？'),[docs.find(item=>item.subject==='续签')!.doc.id])
      for (const {subject,term,alias,doc} of docs) {
        for (const name of [subject,term,...(confirmed ? [alias] : [])]) {
          assert.deepEqual(await compare(name + '由谁负责？'),[doc.id],name)
        }
      }
    }
    const direct = await db.addKnowledge(owner,id,{title:'服务指南',content:'合同查询由档案室负责。'})
    assert.deepEqual(await compare('合同查询由谁负责？'),[direct.id])
  }
})

test('PostgreSQL / 经办方接连接词时只引用有事项依据的原文', options, async t => {
  const phrases = ['来办理','统一办理','统一来办理','全权负责']
  for (const order of [phrases,phrases.toReversed()]) {
    const {db,owner,id,compare} = await setup(t)
    for (const word of order) {
      await db.addKnowledge(owner,id,{title:'续签',content:'续签由合同窗口' + word + '。'})
      assert.deepEqual(await compare('合同查询由谁负责？'),[])
    }
    const direct = await db.addKnowledge(owner,id,{title:'档案',content:'续签由合同窗口全权负责，合同查询请联系信息中心。'})
    assert.deepEqual(await compare('合同查询由谁负责？'),[direct.id])
  }
})

test('PostgreSQL / 学习专员不能替代培训别名，确认后按别名召回', options, async t => {
  const {db,owner,id,compare} = await setup(t)
  const quote = '培训负责角色学习专员。'
  const doc = await db.addKnowledge(owner,id,{title:'培训',content:quote})
  const alias = '公司内部学习班'
  assert.deepEqual(await compare(alias + '由谁负责？'),[])
  const [published] = await db.publishGraph(owner,id,doc.id,{version:1,confirmed:true,facts:[
    {subject:'培训',relation:'handledBy',object:'学习专员',aliases:[alias],quote,part:1},
  ]})
  assert.deepEqual(await compare(alias + '由谁负责？'),[published.id])
})
