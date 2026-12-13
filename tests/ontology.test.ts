import assert from 'node:assert/strict'
import {test} from 'node:test'
import {graphResult, matchGraph, relations, validateGraph, type Fact, type Graph} from '../knowledge/ontology.ts'

function edge(subject: string, relation: string, object: string, ...aliases: string[]): Fact {
  return {subject, relation, object, aliases, quote: subject + relations[relation].label + object}
}

function part(id: string, ...facts: Fact[]) {
  return {id,graph:{version:1, facts} as Graph}
}

const base = edge('异地参会','governedBy','差旅办法','外出开会')
const proof = edge('差旅办法','requires','会议邀请函')
const who = edge('差旅办法','appliesTo','参会人员')
const except = edge('差旅办法','excepts','线上会议')
const procedure = edge('差旅办法','follows','报销流程')
const step = edge('报销流程','hasStep','填写申请')
const owner = edge('报销流程','handledBy','财务专员')
const sources = [part('old',base), part('form',proof), part('people',who,except), part('work',procedure),
  part('step',step), part('role',owner)]
const ids = (q: string) => matchGraph(q,sources).map(m => m.sourceId)
const submit = {version:1, confirmed:true, facts:[{part:2, ...base}]}
const parts = [{content:'开篇'}, {content:'第一条。' + base.quote + '。'}, {content:'附录'}]

test('本体 / 服务端按一基段号绑定引文，清除不保留任何断言', () => {
  assert.deepEqual(validateGraph(submit,parts),[undefined, {version:1,facts:[base]}, undefined])
  assert.deepEqual(validateGraph({...submit,facts:[]},parts),[undefined,undefined,undefined])
  const copy = structuredClone(submit)
  const graph = validateGraph(copy,parts)
  copy.facts[0].aliases.push('不同名称')
  assert.deepEqual(graph[1]?.facts[0],base)
})

test('本体 / 必须显式确认，拒绝未知关系、越界、伪造来源和无效引文', () => {
  for (const invalid of [null,{}, {...submit,actor:'other'}, {...submit,version:2}, {...submit,confirmed:1},
    {...submit,confirmed:false}, {...submit,facts:Array(25).fill(submit.facts[0])}, {...submit,facts:{}}])
    assert.throws(() => validateGraph(invalid,parts))
  for (const invalid of [{part:0},{part:1},{part:2.1},{part:4},{part:'2'}, {relation:'toString'},
    {relation:'__proto__'},{relation:'近似'},{id:'伪造'}, {from:'材料'}, {quote:'异地参会'},
    {quote:'异地参会适用差旅办法'}, {quote:'差旅办法'}, {quote:base.quote.padEnd(501,'。')},
    {subject:'异地参会 '}, {object:''}, {subject:'异地\u200b参会'}, {aliases:null}, {aliases:[7]},
    {aliases:['外出开会','外出开会']}, {aliases:[base.subject]}, {aliases:['ＨＲ','hr']},
    {aliases:['a']},{aliases:['字'.repeat(41)]},{aliases:Array(6).fill('别名')}]) {
    assert.throws(() => validateGraph({...submit,facts:[{...submit.facts[0],...invalid}]},parts))
  }
  assert.throws(() => validateGraph({...submit,facts:[...submit.facts,...submit.facts]},parts),/重复/)
})

test('本体 / 事项别名命中后按关系选出完整两跳证据，顺序与段落输入顺序无关', () => {
  const expected = [{sourceId:'old',fact:base},{sourceId:'form',fact:proof}]
  assert.deepEqual(matchGraph('外出开会要带什么材料？',sources.toReversed()),expected)
  assert.deepEqual(ids('异地参会依据哪项制度？'),['old'])
  assert.deepEqual(ids('异地参会适用对象有哪些？'),['old','people'])
  assert.deepEqual(ids('异地参会有哪些例外？'),['old','people'])
  assert.deepEqual(ids('异地参会怎么办理？'),['old','work'])
  assert.deepEqual(ids('差旅办法找谁办理？'),['work','role'])
  assert.deepEqual(ids('差旅办法包含哪些步骤？'),['work','step'])
  assert.deepEqual(ids('异地参会找谁负责？'),[]) // 三跳，禁止自动延伸
  assert.deepEqual(ids('报销流程谁负责？'),['role'])
  assert.deepEqual(ids('异地参会要会议邀请函吗？'),['old','form'])
})

test('本体 / 不根据内容以外的同名实体推断，不跨类型、别名或可见范围连边', () => {
  const wrong = part('wrong',edge('差旅办法','hasStep','误连节点'))
  assert.deepEqual(matchGraph('外出开会的步骤', [...sources,wrong]),[])
  const implicit = part('implicit',edge('另一制度','requires','误连材料','差旅办法'))
  assert.deepEqual(matchGraph('外出开会准备哪些材料',[sources[0],implicit]),[])
  assert.deepEqual(matchGraph('外出开会准备哪些材料',sources.slice(1)),[])
  assert.deepEqual(matchGraph('外出开会准备哪些材料',[sources[0]]),[])
  assert.deepEqual(ids('新员工参访'),[])
  assert.deepEqual(ids('  '),[])
})

test('本体 / 拉丁词边界、全半角与跨文档名称规范化', () => {
  const a = part('a',edge('设备支持','governedBy','服务 ＡＢ','IT'))
  const b = part('b',edge('服务 ab','requires','工单编号'))
  assert.deepEqual(matchGraph('submit需要哪些材料',[a,b]),[])
  assert.deepEqual(matchGraph('Ｉｔ需要哪些材料',[a,b]).map(m=>m.sourceId),['a','b'])
})

test('本体 / 竞争制度并列展示，按来源计数，超限时不截断路径，明确制度可缩小范围', () => {
  const other = edge('异地参会','governedBy','活动指引')
  const second = edge('活动指引','requires','出席凭证')
  const all = [part('both',base,other),part('rule',proof),part('rule2',second)]
  const q = '异地参会需要什么材料'
  assert.deepEqual(graphResult(q,all),{ambiguous:false,steps:[
    {sourceId:'both',fact:base},{sourceId:'both',fact:other},
    {sourceId:'rule',fact:proof},{sourceId:'rule2',fact:second},
  ]})
  const split = [part('separate',base),part('separate2',other),...all.slice(1)]
  assert.deepEqual(graphResult(q,split),{ambiguous:true,steps:[]})
  assert.deepEqual(matchGraph('异地参会按活动指引要什么材料',split).map(m=>m.sourceId),['separate2','rule2'])
})

test('本体 / 点名适用对象或例外时，与材料要求一起保留，不混用另一制度的同名限定', () => {
  const other = part('another',edge('其他规则','excepts','线上会议'))
  const rows = [...sources,other]
  const query = '外出开会，线上会议需要带哪些材料？'
  assert.deepEqual(matchGraph(query, rows).map(step=>step.fact),[base,proof,except])
  assert.deepEqual(matchGraph('参会人员外出开会需要哪些材料？',rows).map(step=>step.fact),[base,proof,who])
  assert.deepEqual(matchGraph('差旅办法中，线上会议要带会议邀请函吗？',rows).map(step=>step.fact),[proof,except])
  const more = part('more', edge('差旅办法','excepts','远程会议'))
  assert.deepEqual(graphResult('外出开会，线上会议和远程会议都需要哪些材料？',[...rows,more]),
    {ambiguous:true,steps:[]})
})

test('本体 / 范围须逐字见于本段，同段不可混用不同范围或没有范围的事实', () => {
  const scope = '北京分公司'
  const a = {part:1,...base,scope}
  const b = {part:1,...proof,scope}
  const content = scope + '、上海分公司。' + base.quote + proof.quote
  const validate = (facts: unknown[]) => validateGraph({...submit,facts},[{content},{content:'其他分公司'}])
  assert.deepEqual(validate([a,b])[0]?.facts.map(f=>f.scope),[scope,scope])
  const invalid = [null,undefined,[],0,'','北京分公司 ','北京\n分公司','京','其他分公司','【北京】','甲'.repeat(41)]
  for (const value of invalid) assert.throws(()=>validate([{...a,scope:value}]),/范围/)
  assert.throws(()=>validate([a,{...b,scope:'上海分公司'}]),/范围/)
  assert.throws(()=>validate([a,{...proof,part:1}]),/范围/)
  assert.throws(()=>validate([{...base,part:1},b]),/范围/)
})

test('本体 / 同名范围核对规范名，适用对象和例外随证据保留，范围文字不充当检索词', () => {
  const north = '北京 Ａ区'
  const east = '上海分公司'
  const q = '线上会议外出开会需要什么材料？'
  const scoped = (id:string, scope:string, fact:Fact) => part(id,{...fact,scope})
  const rows = [
    scoped('extra','北京 a区',edge('其他事项','governedBy','无关办法')),
    scoped('north',north,base),scoped('proof','北京 a区',proof),scoped('limit',north,except),
    scoped('east',east,base),scoped('other',east,edge('差旅办法','requires','手写单')),
    scoped('noise',east,edge('差旅办法','excepts','线上会议')),
    part('general',base,proof,who,except),
  ]
  assert.deepEqual(graphResult(q,rows),{ambiguous:true,steps:[],scopes:[east,north].sort()})
  const prefix = '【范围:北京   A区】'
  assert.deepEqual(matchGraph(prefix+q,rows).map(s=>s.sourceId),['north','proof','limit'])
  assert.deepEqual(matchGraph('【范围：上海分公司】'+q,rows).map(s=>s.sourceId),['east','other','noise'])
  for (const invalid of [prefix+'【范围：上海分公司】'+q,'【范围：】'+q,'【范围：北京分公司'+q,
    '【范围：西区】'+q, q+prefix,prefix, prefix+'只查其他材料', '【范围：差旅办法】需要什么材料']) {
    assert.deepEqual(graphResult(invalid,rows),{ambiguous:true,steps:[],scopes:[]})
  }
  assert.deepEqual(graphResult(prefix+q,rows.filter(r=>r.id!=='proof')),{ambiguous:true,steps:[],scopes:[]})
})
