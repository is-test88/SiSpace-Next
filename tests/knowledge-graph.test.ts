import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {describe, test, type TestContext} from 'node:test'
import type {Answer, AnswerInput, Source} from '../contracts.ts'
import {PgWorkspace} from './publication-fixture.ts'
import {Database} from '../postgres/database.ts'
import {graphResult, relations} from '../knowledge/ontology.ts'
import {relevant} from '../platform/evidence.ts'
import {testUrl} from './pg-env.ts'

const profile = {name:'合成顾问', instructions:'只使用获准资料'}
const title = '事项指南'
const rule = {subject:'星桥调动', relation:'governedBy', object:'云杉办法',
  quote:'星桥调动适用云杉办法。', aliases:['晨舟行动','内部检索别名']}
const proof = {subject:'云杉办法', relation:'requires', object:'薄荷凭证',
  quote:'云杉办法规定应提交薄荷凭证。', aliases:[]}
const question = {text:'晨舟行动需要哪些材料？', requestId:'ask'}
const form = {version:1, confirmed:true, facts:[{part:1, ...rule}]}
const otherForm = {...form, facts:[{part:1, ...proof}]}
const both = {...form, facts:[{part:1, ...rule}, {part:2, ...proof}]}
const clear = {...form, facts:[]}
const missing = {status:404, code:'NOT_FOUND'}
const stale = {status:409, code:'KNOWLEDGE_CHANGED'}
const invalid = {status:400, code:'INVALID_GRAPH'}

function plainCitations(sources: Source[], expected: Source[]) {
  assert.deepEqual(sources.slice(0,expected.length).map(source => source.id), expected.map(source => source.id))
  for (const source of sources) assert.deepEqual(Object.keys(source).sort(), ['content','id','title'])
  for (const [index,row] of expected.entries()) assert.equal(sources[index].content, row.content)
  assert.doesNotMatch(JSON.stringify(sources), /内部检索别名|governedBy|requires/)
}

describe('PostgreSQL / 知识图谱', () => {
  async function setup(t: TestContext, answer: Answer = async () => ({text:'合成答复'})) {
    const open = () => new PgWorkspace(testUrl(),answer)
    const db = open()
    const peer = open()
    t.after(async () => {
      await Promise.all([db.close(),peer.close()])
    })
    const owner = {tenantId:randomUUID(), userId:'owner'}
    const member = {...owner,userId:'reader'}
    const outsider = {...owner,tenantId:randomUUID()}
    const {id} = await db.createEmployee(owner,profile)
    await db.shareEmployee(owner,id,member)
    return {db,peer,owner,member,outsider,id}
  }

  test('同名独立资料跨文档连接，两跳原文优先于强关键词，模型、成员及历史均无图谱字段', { timeout: 15_000 }, async t => {
    let sent: Source[] = []
    const {db,peer,owner,member,outsider,id} = await setup(t,async input => {
      sent = input.sources
      return {text:'合成答复'}
    })
    const source = await db.addKnowledge(owner,id,{title,content:rule.quote})
    const material = await db.addKnowledge(owner,id,{title,content:proof.quote})
    const [a] = await db.publishGraph(owner,id,source.id,form)
    const [b] = await db.publishGraph(owner,id,material.id,otherForm)
    for (const actor of [member,outsider]) {
      await assert.rejects(async () => peer.publishGraph(actor,id,a.id,clear),missing)
      await assert.rejects(async () => peer.knowledge(actor,id),missing)
    }
    const second = (await db.createEmployee(owner,profile)).id
    await assert.rejects(async () => db.publishGraph(owner,second,a.id,clear),stale)
    const foreign = await db.addKnowledge(owner,second,{title,content:proof.quote})
    const [outside] = await db.publishGraph(owner,second,foreign.id,otherForm)
    for(let i=0;i<4;i++) await db.addKnowledge(owner,id,{title:question.text,content:'关键词干扰项'+i})
    const thread = await peer.turn(member,{employeeId:id,...question})
    plainCitations(sent,[a,b])
    plainCitations(thread.messages[1].sources,[a,b])
    assert.equal(sent.some(s => s.id === outside.id),false)
    assert.deepEqual(await db.history(member,thread.id),thread)
    await db.revokeKnowledge(owner,id,b.id)
    const hidden = await peer.history(member,thread.id)
    assert.equal(hidden.messages[1].redacted,true)
    assert.deepEqual(hidden.messages[1].sources,[])
    assert.doesNotMatch(JSON.stringify(hidden),/薄荷凭证|合成答复/)
    await db.turn(member,{employeeId:id,...question,requestId:'no-sibling'})
    assert.ok(!sent.some(s => s.id === outside.id || s.content.includes('薄荷凭证')))
    await db.unshareEmployee(owner,id,member)
    await assert.rejects(async () => peer.history(member,thread.id),missing)
  })

  test('两个制度的四份依据超出引用上限时先澄清，禁止截断并发送给模型', { timeout: 15_000 }, async t => {
    let calls = 0
    const {db,owner,member,id} = await setup(t,async () => {
      calls++
      return {text:'仅在澄清后回答'}
    })
    const edges = [
      rule, proof, {...rule, object:'白杨细则', quote:'星桥调动按白杨细则执行。'},
      {...proof, subject:'白杨细则', object:'树叶单据', quote:'白杨细则另需树叶单据。'},
    ]
    const sources: Source[] = []
    for (const edge of edges) {
      const old = await db.addKnowledge(owner,id,{title,content:edge.quote})
      const [updated] = await db.publishGraph(owner,id,old.id,{...form,facts:[{part:1,...edge}]})
      sources.push(updated)
    }
    await assert.rejects(async () => db.turn(member,{employeeId:id,...question}),
      {status:409,code:'KNOWLEDGE_AMBIGUOUS'})
    assert.equal(calls,0)
    assert.deepEqual(await db.conversations(member),[])
    const reply = await db.turn(member,{employeeId:id,requestId:'clarified',text:'晨舟行动按云杉办法需要哪些材料？'})
    assert.equal(calls,1)
    plainCitations(reply.messages[1].sources,sources.slice(0,2))
    assert.doesNotMatch(JSON.stringify(reply),/白杨细则|树叶单据/)
  })

  test('同名制度按范围澄清，选择后只用本范围原文和历史，撤回不会污染另一范围', { timeout: 15_000 }, async t => {
    const calls: AnswerInput[] = []
    const {db,peer,owner,member,outsider,id} = await setup(t,async input => {
      calls.push(input)
      return {text:'合成答复' + calls.length}
    })
    const subject = '异地参会'
    const policy = '差旅办法'
    const text = '外出开会需要哪些材料？'
    const label = '云杉巡检记录'
    async function publish(scope:string, material:string, actor=owner, employee=id) {
      const result: Source[] = []
      for (const edge of [
        {subject,relation:'governedBy',object:policy,aliases:['外出开会']},
        {subject:policy,relation:'requires',object:material,aliases:[]},
      ]) {
        const quote = edge.subject + relations[edge.relation].label + edge.object + '。'
        const src = await db.addKnowledge(actor,employee,{title:label,content:scope + '。' + quote})
        const input = {...form,facts:[{...edge,part:1,scope,quote}]}
        const [row] = await db.publishGraph(actor,employee,src.id,input)
        assert.deepEqual(await peer.publishGraph(actor,employee,src.id,input),[row])
        result.push(row)
      }
      return result
    }
    const beijing = await publish('北京分公司','邀请函')
    const shanghai = await publish('上海分公司','签到单')
    await publish('杭州分公司','其他员工资料',owner,(await db.createEmployee(owner,profile)).id)
    await publish('深圳分公司','其他组织资料',outsider,(await db.createEmployee(outsider,profile)).id)
    await db.addKnowledge(owner,id,{title:text,content:'无范围的同题干扰资料'})
    const ask = (text:string, conversationId?:string) => peer.turn(member,
      {employeeId:id,text,conversationId,requestId:randomUUID()})
    async function clarify(query:string, scopes?:string[]) {
      const count = calls.length
      await assert.rejects(ask(query), (error:{status:number;code:string;scopes?:string[]}) => {
        assert.equal(error.status,409)
        assert.equal(error.code,'KNOWLEDGE_AMBIGUOUS')
        if (scopes) assert.deepEqual(error.scopes?.toSorted(),scopes.toSorted())
        return true
      })
      assert.equal(calls.length,count)
    }
    await clarify(text,['北京分公司','上海分公司'])
    await clarify('【范围：深圳分公司】'+text)
    await clarify('【范围：北京分公司】'+label)
    assert.deepEqual(await db.conversations(member),[])

    const bj = '【范围：北京分公司】'+text
    const sh = '【范围：上海分公司】'+'长'.repeat(1100)+text
    const first = await ask(bj)
    const second = await ask(sh,first.id)
    const all = await db.knowledge(owner,id)
    for (const [i,expected] of [beijing,shanghai].entries()) {
      assert.deepEqual(calls[i].history,[])
      assert.equal(calls[i].sources.length,2)
      plainCitations(calls[i].sources,expected)
      assert.deepEqual(calls[i].sources,relevant(i ? sh : bj,all))
      assert.deepEqual(second.messages[i*2+1].sources,calls[i].sources)
    }
    await ask('【范围：上海分公司】'+text,first.id)
    assert.deepEqual(calls[2].history,[{role:'user',text:sh},{role:'assistant',text:second.messages[3].text}])
    // 仅标题命中时，普通原文回退不能把带范围的正文交给模型。
    assert.deepEqual((await ask(label,first.id)).messages.at(-1)?.sources,[])
    assert.deepEqual(calls.at(-1)?.history,[])
    await db.revokeKnowledge(owner,id,beijing[1].id)
    await clarify(bj)
    await clarify('【范围：北京分公司】外出开会按差旅办法需要哪些材料？')
    const {messages} = await peer.history(member,first.id)
    assert.equal(messages[1].redacted,true)
    assert.deepEqual(messages[3],second.messages[3])
    await db.revokeKnowledge(owner,id,beijing[0].id)
    await clarify(text,['上海分公司'])
    await clarify(bj)
    plainCitations((await ask('【范围：上海分公司】'+text)).messages[1].sources,shanghai)
    await db.unshareEmployee(owner,id,member)
    await assert.rejects(ask(text),missing)
  })

  test('分段保存和同请求重试，清除后重标不恢复历史，正文换版不沿用图谱', { timeout: 15_000 }, async t => {
    const {db,peer,owner,member,id} = await setup(t)
    const sections = [rule.quote,proof.quote]
    const old = await db.importKnowledge(owner,id,title,sections)
    await assert.rejects(async () => db.publishGraph(owner,id,old[1].id,both),stale)
    const parts = await db.publishGraph(owner,id,old[0].id,both)
    assert.equal(parts.length,2)
    assert.ok(parts.every((p,i) => p.edition === 2 && p.id !== old[i].id))
    assert.deepEqual(parts.map(p => p.graph),[{version:1,facts:[rule]}, {version:1,facts:[proof]}])
    const version = await db.revision(owner)
    assert.deepEqual(await peer.knowledge(owner,id),parts)
    assert.deepEqual(await peer.publishGraph(owner,id,old[0].id,both),parts)
    assert.deepEqual(await peer.importKnowledge(owner,id,title,sections),parts)
    assert.equal(await peer.revision(owner),version)
    const answer = await peer.turn(member,{employeeId:id,...question})
    plainCitations(answer.messages[1].sources,parts)
    await peer.turn(member,{employeeId:id,conversationId:answer.id,requestId:'follow',text:'请继续'})
    const removed = await db.publishGraph(owner,id,parts[0].id,clear)
    assert.deepEqual(removed.map(r => r.content),sections)
    assert.ok(removed.every(r => !r.graph))
    await assert.rejects(async () => db.publishGraph(owner,id,parts[0].id,both),stale)
    const again = await peer.publishGraph(owner,id,removed[0].id,both)
    assert.deepEqual(await db.knowledge(owner,id),again)
    const history = await db.history(member,answer.id)
    assert.equal(history.messages.length,4)
    for (const message of history.messages.filter(m => m.role === 'assistant')) {
      assert.equal(message.redacted,true)
      assert.deepEqual(message.sources,[])
    }
    const current = await db.turn(member,{employeeId:id,...question,requestId:'new'})
    const next = await peer.replaceKnowledge(owner,id,again[0].id,title,[rule.quote,'新制度另行发布。'])
    assert.ok(next.every(r => !r.graph))
    await assert.rejects(async () => peer.publishGraph(owner,id,again[0].id,both),stale)
    assert.equal((await db.history(member,current.id)).messages[1].redacted,true)
    assert.deepEqual(await peer.knowledge(owner,id),next)
  })

  test('段号、确认证据和受控关系都须有效，写入时失权回滚，原内容及版本不变', { timeout: 15_000 }, async t => {
    const {db,peer,owner,id} = await setup(t)
    const long = rule.quote.padEnd(501,'甲')
    const original = await db.importKnowledge(owner,id,title,[long,proof.quote])
    const revision = await db.revision(owner)
    const root = original[0].id
    const fact = form.facts[0]
    for (const bad of [
      {...form,confirmed:false}, {...form,version:2}, {...form,actor:'owner'},
      {...form,facts:[fact,fact]}, {...form,facts:[fact,{part:1,...proof}]},
      ...[{part:0},{part:1.5},{part:3},{part:2},{quote:''},{quote:long},{quote:'星桥调动'},
        {quote:'星桥调动执行云杉办法。'},{object:'其他制度'},{subject:'其他事项'},
        {relation:'__proto__'},{relation:'arbitrary'},{aliases:['AB','ａｂ']},{aliases:[rule.subject]},
        {scope:'从未提及的分公司'},{scope:[]},{scope:null},{sourceId:root}].map(fields => ({...form,facts:[{...fact,...fields}]})),
    ]) await assert.rejects(async () => db.publishGraph(owner,id,root,bad),invalid)
    let checks = 0
    await assert.rejects(async () => db.publishGraph(owner,id,root,both,() => {
      if (++checks === 2) throw Error('账号已停用')
    }),/账号已停用/)
    assert.deepEqual(await peer.knowledge(owner,id),original)
    assert.equal(await peer.revision(owner),revision)
  })

  test('两份并发标注不互相覆盖，生成期间清除关系后拒绝继续发送', { timeout: 15_000 }, async t => {
    let anchor = ''
    let sent = false
    const {db,peer,owner,member,id} = await setup(t,async (_input,control) => {
      await peer.publishGraph(owner,id,anchor,clear)
      await control!.beforeSend!()
      sent = true
      return {text:'不应写入'}
    })
    const old = await db.addKnowledge(owner,id,{title,content:rule.quote})
    const attempts = await Promise.allSettled([db,peer].map(async (ws,i) => ws.publishGraph(owner,id,old.id,{
      ...form, facts:[{...form.facts[0],aliases:['晨舟行动','核对代号'+i]}],
    })))
    assert.equal(attempts.filter(r => r.status === 'fulfilled').length,1)
    assert.ok(attempts.some(r => r.status === 'rejected' && r.reason.code === stale.code))
    const rows = await peer.knowledge(owner,id)
    assert.equal(rows.length,1)
    anchor = rows[0].id
    await assert.rejects(db.turn(member,{employeeId:id,requestId:'test',text:'晨舟行动依据哪项制度？'}),
      {code:'CONTEXT_CHANGED'})
    assert.equal(sent,false)
    assert.deepEqual(await db.conversations(member),[])
  })
})

test('PostgreSQL / 图谱候选查询和授权全集检索的引用、顺序、澄清与撤回一致',
  {timeout:20_000}, async t => {
    const calls: Source[][] = []
    const db = new PgWorkspace(testUrl(),async input => {
      calls.push(input.sources)
      return {text:'仅核对引用'}
    })
    t.after(() => db.close())
    const owner = {tenantId:randomUUID(),userId:'owner'}
    const member = {...owner,userId:'reader'}
    const {id} = await db.createEmployee(owner,profile)
    await db.shareEmployee(owner,id,member)

    function edge(subject:string, relation:string, object:string, ...aliases:string[]) {
      return {part:1,subject,relation,object,aliases,quote:subject + relations[relation].label + object + '。'}
    }
    async function publish(facts:ReturnType<typeof edge>[], actor = owner, employee = id) {
      const src = await db.addKnowledge(actor,employee,{title,content:facts.map(f=>f.quote).join('')})
      const [row] = await db.publishGraph(actor,employee,src.id,{...form,facts})
      return row.id
    }
    const bridge = await publish([edge('设备维护','governedBy','支持 ＡＢ','IT','移交电脑','A-B','𠀀桥')])
    await publish([edge('支持 ab','requires','报修单'),edge('支持 ab','requires','编号卡')])
    await publish([edge('支持 ab','appliesTo','值班员'),edge('支持 ab','excepts','远程维修')])
    await publish([edge('支持 ab','follows','报修流程')])
    await publish([edge('报修流程','hasStep','描述故障'),edge('报修流程','handledBy','技术岗')])
    await publish([edge('支持 ab','hasStep','同名流程'),edge('其他制度','requires','别名误连','支持 ab')])
    await publish([edge('车','governedBy','借车办法')])
    await publish([edge('借车办法','requires','驾照')])
    // 三个名称尾部相同，指向不同制度。索引召回不能代替完整名称命中。
    for (const name of ['松柏','远山','南海']) {
      await publish([edge(name+'临时外勤登记','governedBy',name+'外勤规定')])
      await publish([edge(name+'外勤规定','requires',name+'登记表')])
    }
    const fallback = await db.addKnowledge(owner,id,{title:'旧物回收',content:'旧物回收在北门。'})
    for (const actor of [owner,{...owner,tenantId:randomUUID()}]) {
      const sibling = await db.createEmployee(actor,profile)
      await publish([edge('支持 ab','requires','越界单据')],actor,sibling.id)
    }

    // 对照组使用负责人可见的全部原文和图谱，模型输入、持久化引用都须逐条相等。
    async function compare(queries:string[]) {
      const all = await db.knowledge(owner,id)
      for (const text of queries) {
        const before = calls.length
        const ask = () => db.turn(member,{employeeId:id,text,requestId:randomUUID()})
        if (graphResult(text,all).ambiguous) {
          await assert.rejects(ask,{status:409,code:'KNOWLEDGE_AMBIGUOUS'},text)
          assert.equal(calls.length,before,text)
          continue
        }
        const expected = relevant(text,all)
        const answer = await ask()
        assert.deepEqual(calls[before],expected,text)
        assert.deepEqual(answer.messages[1].sources,expected,text)
      }
    }
    await compare([
      '设备维护需要什么材料？','移交电脑需要哪些材料','Ｉｔ准备什么？','(iT) 带什么','A－b带什么',
      'submit需要什么材料','IT_2要什么材料','IT2带什么','submit，IT需要什么材料',
      '𠀀桥依据哪项制度？','车需要带什么？','支持　 Ａb 需要什么材料？','报修单','设备维护要编号卡吗',
      '值班员移交电脑需要哪些材料？','远程维修时设备维护有哪些材料','移交电脑有哪些例外？',
      '设备维护怎么申请','支持 ab 包含哪些步骤？','支持 AB 找谁？','报修流程由谁办理？',
      '设备维护找谁？','松柏临时外勤登记需要哪些材料？','远山临时外勤登记依据哪项制度？',
      '南海临时外勤登记需要什么资料？','长'.repeat(1100)+'设备维护需要哪些材料？','旧物回收','ZZZ404',
    ])
    assert.deepEqual(calls.at(-2),[{id:fallback.id,title:fallback.title,content:fallback.content}])
    await publish([edge('设备维护','governedBy','备用办法')])
    await publish([edge('备用办法','requires','附表')])
    await compare(['设备维护需要什么材料？','设备维护按备用办法需要什么材料？'])
    await db.revokeKnowledge(owner,id,bridge)
    await compare(['设备维护需要什么材料？','移交电脑需要哪些材料？'])
    assert.ok(calls.slice(-2).every(items => items.every(s => s.id !== bridge)))
  })

test('PostgreSQL / 索引延续原文的组织、员工、用途与撤权限制，成员不能反写索引',
  {timeout:15_000}, async t => {
    const db = new PgWorkspace(testUrl(),async () => ({text:'模拟'}))
    const conn = new Database(testUrl())
    t.after(async () => {await Promise.all([db.close(),conn.close()])})
    const actor = {tenantId:randomUUID(),userId:'owner'}
    const member = {...actor,userId:'member'}
    const foreign = {...actor,tenantId:randomUUID()}
    const {id} = await db.createEmployee(actor,profile)
    const sibling = await db.createEmployee(actor,profile)
    await db.shareEmployee(actor,id,member)
    for (const employee of [id,sibling.id]) {
      const old = await db.addKnowledge(actor,employee,{title,content:rule.quote})
      await db.publishGraph(actor,employee,old.id,form)
    }
    // 不在 SQL 中手动传入租户或员工，直接检验数据库策略。
    const read = (user:typeof actor, scope:'turn'|'read'|'history') => conn.run(user,scope, async sql =>
      (await sql.query('SELECT employee,source,token FROM knowledge_keys')).rows)
    const found = await read(member,'turn')
    assert.ok(found.length)
    assert.ok(found.every(row => row.employee===id && /^[mn][a-f0-9]{64}$/.test(row.token)))
    for (const rows of [await read(member,'history'),await read(member,'read'),await read(foreign,'turn')]) {
      assert.deepEqual(rows,[])
    }
    await assert.rejects(conn.run(member,'write',async sql => sql.query(
      'INSERT INTO knowledge_keys(tenant,employee,source,token) VALUES(org(),$1,$2,$3)',
      [id,found[0].source,'n'+'0'.repeat(64)])),{code:'42501'})
    await assert.rejects(conn.run(actor,'write',async sql => sql.query(
      'DELETE FROM knowledge_keys WHERE employee=$1',[id])),{code:'42501'})
    await db.unshareEmployee(actor,id,member)
    assert.deepEqual(await read(member,'turn'),[])
    assert.ok((await read(actor,'turn')).length>found.length)
  })
