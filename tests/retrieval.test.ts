import assert from 'node:assert/strict'
import { test } from 'node:test'
import { examples } from '../local.ts'
import { relevant } from '../platform/evidence.ts'

// 快捷问题的回归用例。顺序反转后，首条仍应由匹配度决定。
const scenarios = [
  [0, '员工不认可绩效目标，怎么沟通？', '绩效目标有分歧时的沟通建议', ['给主管的回复草稿']],
  [0, '怎么记录与员工的沟通过程？', '怎么记录沟通过程', ['给主管的回复草稿']],
  [0, '员工不认可绩效目标，怎么给主管拟一段回复？', '给主管的回复草稿', ['怎么记录沟通过程']],
  [1, '会议室投屏连接失败，怎么排查？', '会议室投屏连接失败', ['VPN 连接排查', '怎样反馈 VPN 问题']],
  [1, 'VPN 连接不上，怎么办？', 'VPN 连接排查', ['会议室投屏连接失败']],
  [1, '反馈 VPN 连接问题时，需要提供哪些信息？', '怎样反馈 VPN 问题', ['会议室投屏连接失败']],
] as const

for (const [index, question, expected, excluded] of scenarios) {
  test(question, () => {
    const sources = examples[index].knowledge.map((item, i) => ({ ...item, id: String(i) }))
    for (const order of [sources, sources.toReversed()]) {
      const titles = relevant(question, order).map(hit => hit.title)
      assert.equal(titles[0], expected)
      for (const title of excluded) assert.ok(!titles.includes(title))
    }
  })
}

test('区分性强的标题词优先，正文重复词不增加分数，无匹配时不补位', () => {
  const docs = [
    { id: 'a', title: 'Museum opening hours', content: 'museum '.repeat(100) },
    { id: 'b', title: 'Museum exhibits', content: 'photography' },
    { id: 'c', title: 'Museum tickets', content: 'discounts' },
  ]
  assert.deepEqual(relevant('Museum exhibits', docs), [docs[1]])
  assert.deepEqual(relevant('Where are tickets for the museum?', docs), [docs[2]])
  assert.deepEqual(relevant('hotels nearby', docs), [])
})

test('同等相关时保持原顺序，最多选三条，精确短条目可被检索', () => {
  const docs = ['a', 'b', 'c', 'd'].map(id => ({ id, title: id, content: '海棠' }))
  assert.deepEqual(relevant('海棠的花期', docs), docs.slice(0, 3))
})

const responsibilityDocs = ['培训','续签','考勤异常','调休'].map((title,i) =>
    ({id:String(i),title,content:title + '负责角色为服务部门，受理后办理审批并处理。'}))

for (const suffix of ['，谁是负责人？','由谁来负责处理？','由哪个部门负责办理？','请问哪位同事负责？','，负责的是谁？']) {
  test('责任问法只用事项匹配原文' + suffix, () => {
    const docs = responsibilityDocs
    for (const pool of [docs,docs.toReversed(),docs.slice(0,1)]) {
      assert.deepEqual(relevant('门卡丢失' + suffix,pool),[])
      assert.deepEqual(relevant('培训' + suffix,pool),[docs[0]])
      assert.deepEqual(relevant('研修' + suffix,pool),[docs[0]])
    }
  })
}

test('责任问法不能独自成为依据，单篇、正序和逆序都需要命中事项', () => {
  const docs = responsibilityDocs
  for (const pool of [docs.slice(0,1),docs,docs.toReversed()]) {
    for (const question of ['门卡丢失由谁负责？','谁来办理印章借用？','停车证归哪个部门负责？','停车证谁审批？','车辆年检负责人是谁？','谁处理失物招领？','谁受理搬迁？']) {
      assert.deepEqual(relevant(question,pool),[],question)
    }
    assert.deepEqual(relevant('培训由谁负责？',pool),[docs[0]])
    assert.deepEqual(relevant('研修由谁负责？',pool),[docs[0]])
    assert.deepEqual(relevant('服务部门由谁负责？',pool),pool.slice(0,3))
  }
})

test('保留完整标题及正常业务词，关系问法不误命中同名短标题', () => {
  for (const title of ['负责','负责人','谁来办理','审批']) {
    const doc = {id:'1',title,content:'岗位说明'}
    assert.deepEqual(relevant(title,[doc]),[doc])
    assert.deepEqual(relevant('门卡丢失由谁负责？',[doc]),[])
  }
  const doc = {id:'2',title:'工作说明',content:'公章审批流程'}
  assert.deepEqual(relevant('审批流程怎么走？',[doc]),[doc])
})

test('询问经办方时保留独立业务词、真实事项和完整标题', () => {
  const approval = {id:'a',title:'审批',content:'印章使用说明'}
  const badge = {id:'b',title:'门卡丢失',content:'联系行政服务台'}
  const exact = {id:'c',title:'谁是负责人',content:'岗位清单'}
  const pool = [approval,badge,exact,...responsibilityDocs]
  assert.deepEqual(relevant('审批由谁负责？',pool),[approval])
  assert.deepEqual(relevant('谁是负责人',pool),[exact])
  assert.deepEqual(relevant('门卡丢失，谁是负责人？',pool),[badge])
  assert.deepEqual(relevant('请问哪一位员工来负责受理门卡丢失？',pool),[badge])
  assert.deepEqual(relevant('门卡丢失由哪个部门负责审批？',pool),[badge])
  assert.deepEqual(relevant('谁是经办人？',pool),[])
})

for (const [content,item,handler] of [
  ['续签负责角色合同窗口。','合同查询','合同窗口'],
  ['调休的负责部门为排班中心。','排班调整','排班中心'],
  ['培训经办人：学习专员。','学习计划','学习专员'],
  ['报销由财务团队办理。','财务分析','财务团队'],
]) {
  test('询问事项不能只靠经办方局部匹配 / ' + handler, () => {
    const source = {id:'a',title:'分工',content}
    assert.deepEqual(relevant(item + '由谁负责？',[source]),[])
    assert.deepEqual(relevant(handler + '由谁负责？',[source]),[source])
    assert.deepEqual(relevant(handler,[source]),[source])
    for (const direct of [{...source,title:item},{...source,content:content + item + '请联系前台。'}]) {
      assert.deepEqual(relevant(item + '由谁负责？',[direct]),[direct])
    }
  })
}

test('经办方名称包含完整事项时仍可查到，普通原文不按角色过滤', () => {
  const direct = {id:'a',title:'服务分工',content:'负责角色为合同查询窗口。'}
  const text = {id:'b',title:'档案',content:'合同归档后可查阅。'}
  assert.deepEqual(relevant('合同查询由谁负责？',[direct]),[direct])
  assert.deepEqual(relevant('谁来办理合同查询？',[direct]),[direct])
  assert.deepEqual(relevant('合同查询由谁负责？',[text]),[text])
})

for (const [title,handler,verb,item] of [
  ['续签','合同窗口','统一来办理','合同查询'],
  ['续签','合同窗口','全权负责','合同查询'],
  ['调休','排班中心','核实排期后再统一受理','排班调整'],
  ['培训','学习专员','按所在区域分别跟进','学习计划'],
  ['续签','合同窗口','来办理','合同查询'],
  ['续签','合同窗口','统一办理','合同查询'],
  ['调休','排班中心','集中受理','排班调整'],
  ['培训','学习专员','直接跟进','学习计划'],
  ['报销','财务团队','统一审批','财务分析'],
]) {
  test('经办方与动作之间的连接词不提供事项依据 / ' + verb, () => {
    const doc = {id:'a',title,content:title + '由' + handler + verb + '。'}
    const question = item + '由谁负责？'
    assert.deepEqual(relevant(question,[doc]),[])
    assert.deepEqual(relevant(handler + '由谁负责？',[doc]),[doc])
    assert.deepEqual(relevant(title + '由谁负责？',[doc]),[doc])
    assert.deepEqual(relevant(item,[doc]),[doc])
    const later = {...doc,content:doc.content.replace('。','，' + item + '另由前台受理。')}
    assert.deepEqual(relevant(question,[later]),[later])
  })
}

test('角色与动作间的事项原文仍可查找', () => {
  const doc = {id:'a',title:'续签',content:'续签由合同窗口登记材料后交服务中心办理。'}
  assert.deepEqual(relevant('登记材料由谁负责？',[doc]),[doc])
  assert.deepEqual(relevant('材料归档由谁负责？',[doc]),[doc])
})

test('同分句只排除称谓，保留称谓前后和下个分句的事项', () => {
  const question = '合同查询由谁负责？'
  for (const content of [
    '续签由合同窗口负责，合同查询请联系信息中心。',
    '续签由合同窗口核对合同查询记录后办理。',
    '合同查询由合同窗口统一来办理。',
  ]) {
    const doc = {id:'a',title:'续签',content}
    assert.deepEqual(relevant(question,[doc]),[doc],content)
  }
})

test('其他分句的动作不能把前文称谓判作经办方', () => {
  for (const boundary of ['，', '。', '；', '！', '？', '\n', ',', ';']) {
    const doc = {id:'a',title:'指引',content:'由合同窗口出发' + boundary + '前往大厅办理。'}
    assert.deepEqual(relevant('合同查询由谁负责？',[doc]),[doc],boundary)
  }
})
