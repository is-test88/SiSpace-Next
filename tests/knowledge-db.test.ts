import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { describe, test, type TestContext } from 'node:test'
import type { Answer } from '../contracts.ts'
import { PgWorkspace } from './publication-fixture.ts'
import { testUrl } from './pg-env.ts'

const profile = { name: '顾问', instructions: '角色说明' }
const title = '员工手册'
const text = ['考勤规则', '  合成休假规则\n', '成本管理']
const missing = { status: 404, code: 'NOT_FOUND' }
const ask = { text: '休假规则', requestId: 'first' }

describe('PostgreSQL / 文档', () => {
  async function setup(t: TestContext, answer: Answer = async () => ({ text: '合成回答' })) {
    const open = () => new PgWorkspace(testUrl(), answer)
    const db = open()
    const peer = open()
    t.after(async () => { await Promise.all([db.close(), peer.close()]) })
    const owner = { tenantId: randomUUID(), userId: 'owner' }
    const member = { ...owner, userId: 'shared' }
    const outsider = { ...owner, tenantId: randomUUID() }
    const { id } = await db.createEmployee(owner, profile)
    await db.shareEmployee(owner, id, member)
    return { db, peer, owner, member, outsider, id }
  }

  test('并发导入同一文档仅存一组，重复回读不变更组织版本，不同员工隔离', { timeout: 15_000 }, async t => {
    const { db, peer, owner, id } = await setup(t)
    const before = await db.revision(owner)
    const [parts, copy] = await Promise.all([db.importKnowledge(owner, id, title, text),
      peer.importKnowledge(owner, id, title, text)])
    assert.deepEqual(copy, parts)
    assert.deepEqual(parts.map(s => s.content), text)
    assert.deepEqual(parts.map(s => s.title), text.map((_, i) => title + ' · ' + (i + 1) + '/3'))
    assert.ok(parts.every(s => s.documentId === parts[0].id))
    assert.deepEqual(await peer.knowledge(owner, id), parts)
    const after = await db.revision(owner)
    assert.notEqual(after, before)
    assert.deepEqual(await db.importKnowledge(owner, id, title, text), parts)
    assert.equal(await peer.revision(owner), after)
    const otherId = (await db.createEmployee(owner, profile)).id
    const other = await db.importKnowledge(owner, otherId, title, text)
    assert.notEqual(parts[0].id, other[0].id)
    await assert.rejects(async () => db.revokeKnowledge(owner, otherId, parts[0].id), missing)
    assert.deepEqual(await peer.knowledge(owner, otherId), other)
    const revised = await db.importKnowledge(owner, id, title, ['新规则', text[1], text[2]])
    assert.notEqual(revised[0].id, parts[0].id)
    await db.revokeKnowledge(owner, id, revised[2].id)
    assert.deepEqual(await peer.knowledge(owner, id), parts)
  })

  test('手工同名同正文不并组，伪造组号被忽略，单段可重复提交', { timeout: 15_000 }, async t => {
    const { db, peer, owner, id } = await setup(t)
    const [single] = await db.importKnowledge(owner, id, title, [text[0]])
    assert.deepEqual(single, { id: single.id, title, content: text[0] })
    const parts = await db.importKnowledge(owner, id, title, text)
    const fake = { ...parts[0] }
    const manual = await db.addKnowledge(owner, id, fake)
    assert.deepEqual(manual, { title: parts[0].title, content: text[0], id: manual.id })
    await peer.revokeKnowledge(owner, id, parts[1].id)
    assert.deepEqual(await db.knowledge(owner, id), [manual, single])
    assert.deepEqual(await peer.importKnowledge(owner, id, title, [text[0]]), [single])
    await db.revokeKnowledge(owner, id, single.id)
    assert.deepEqual(await db.knowledge(owner, id), [manual])
  })

  test('授权成员可按段引用，不能列出、写入或撤回。撤回任一段隐藏整组依赖，再导入不恢复旧回答', { timeout: 15_000 }, async t => {
    const { db, peer, owner, member, outsider, id } = await setup(t)
    await peer.verifyOwner(owner, id)
    const parts = await db.importKnowledge(owner, id, title, text)
    for (const a of [member, outsider]) {
      await assert.rejects(async () => db.verifyOwner(a, id), missing)
      await assert.rejects(async () => db.importKnowledge(a, id, title, text), missing)
      await assert.rejects(async () => db.revokeKnowledge(a, id, parts[0].id), missing)
      await assert.rejects(async () => db.knowledge(a, id), missing)
    }
    const first = await peer.turn(member, { employeeId: id, ...ask })
    assert.deepEqual(first.messages[1].sources.map(s => s.id), [parts[1].id])
    assert.equal(first.messages[1].sources[0].documentId, undefined)
    await db.turn(member, { employeeId: id, text: '继续', conversationId: first.id, requestId: 'next' })
    await db.revokeKnowledge(owner, id, parts[2].id)
    assert.deepEqual(await db.knowledge(owner, id), [])
    const replacement = await db.importKnowledge(owner, id, title, text)
    assert.ok(replacement.every(r => !parts.some(p => p.id === r.id)))
    const thread = await peer.history(member, first.id)
    for (const answer of [thread.messages[1], thread.messages[3]]) {
      assert.ok(answer.redacted)
      assert.deepEqual(answer.sources, [])
      assert.ok(!answer.text.includes('合成回答'))
    }
    await assert.rejects(async () => db.revokeKnowledge(owner, id, parts[2].id), missing)
  })

  test('生成中撤回整组，已生成但未提交的答案不能入库', { timeout: 15_000 }, async t => {
    const { db, peer, owner, member, id } = await setup(t, async () => {
      await peer.revokeKnowledge(owner, id, parts[0].id)
      return { text: '已失效' }
    })
    const parts = await db.importKnowledge(owner, id, title, text)
    await assert.rejects(db.turn(member, { employeeId: id, ...ask }), { status: 409, code: 'CONTEXT_CHANGED' })
    assert.deepEqual(await db.conversations(member), [])
  })

  test('多段换版整组替换、保留同名独立条目、隐藏直接及继承回答，同键可回读', { timeout: 15_000 }, async t => {
    const {db,peer,owner,member,outsider,id}=await setup(t)
    const keep=await db.addKnowledge(owner,id,{title,content:'独立的旧资料'})
    const old=await db.importKnowledge(owner,id,title,text)
    const before=await db.revision(owner)
    const first=await peer.turn(member,{employeeId:id,...ask})
    await peer.turn(member,{employeeId:id,text:'继续',requestId:'follow-up',conversationId:first.id})
    const next=['新版','休假规则只看最新版']
    for (const actor of [member,outsider])
      await assert.rejects(async()=>peer.replaceKnowledge(actor,id,old[0].id,title,next),missing)
    await assert.rejects(async()=>db.replaceKnowledge(owner,id,old[1].id,title,next),{code:'KNOWLEDGE_CHANGED'})
    await assert.rejects(async()=>peer.replaceKnowledge(owner,id,old[0].id,title,{content:old[0].content}),
      {status:409,code:'WHOLE_DOCUMENT_REQUIRED'})
    assert.deepEqual((await peer.history(member,first.id)).messages[1],first.messages[1])
    assert.deepEqual(await db.replaceKnowledge(owner,id,old[0].id,title,text),old)
    assert.equal(await db.revision(owner),before)
    const parts=await db.replaceKnowledge(owner,id,old[0].id,title,next)
    assert.ok(parts.every(s=>s.edition===2 && s.revisedAt && !old.some(o=>o.id===s.id)))
    assert.deepEqual(parts.map(s=>s.content),next)
    const after=await db.revision(owner)
    assert.notEqual(after,before)
    assert.deepEqual(await peer.replaceKnowledge(owner,id,old[0].id,title,next),parts)
    assert.deepEqual(await peer.importKnowledge(owner,id,title,next),parts)
    assert.equal(await peer.revision(owner),after)
    assert.deepEqual(await db.knowledge(owner,id),[...parts,keep])
    for(const row of (await peer.history(member,first.id)).messages.filter(m=>m.role==='assistant')){
      assert.equal(row.redacted,true)
      assert.deepEqual(row.sources,[])
    }
    const newer=await peer.turn(member,{employeeId:id,text:ask.text,requestId:'new'})
    assert.equal(newer.messages[1].sources[0].id,parts[1].id)
    assert.deepEqual(Object.keys(newer.messages[1].sources[0]).sort(),['content','id','title'])
    const third=await peer.replaceKnowledge(owner,id,parts[0].id,'新标题',['下月生效的新规则'])
    assert.equal(third[0].edition,3)
    await assert.rejects(async()=>db.replaceKnowledge(owner,id,old[0].id,title,next),{code:'KNOWLEDGE_CHANGED'})
    await peer.revokeKnowledge(owner,id,third[0].id)
    await assert.rejects(async()=>db.replaceKnowledge(owner,id,parts[0].id,'新标题',['下月生效的新规则']),{code:'KNOWLEDGE_CHANGED'})
    assert.deepEqual(await peer.knowledge(owner,id),[keep])
  })

  test('两人持有相同的旧版时仅一人成功，版本冲突、重复目标、撤权与输入异常均保持原文', { timeout: 15_000 }, async t =>{
    const {db,peer,id,owner,member}=await setup(t)
    const occupied=await db.importKnowledge(owner,id,title,text)
    const old=await db.addKnowledge(owner,id,{title:'休假规则',content:'休假规则条款'})
    const version=await db.revision(owner)
    const original=await db.turn(member,{employeeId:id,...ask})
    await assert.rejects(async()=>peer.replaceKnowledge(owner,id,old.id,title,text),{code:'KNOWLEDGE_EXISTS'})
    await assert.rejects(async()=>peer.replaceKnowledge(owner,id,old.id,title,['正常','']),{code:'INVALID_INPUT'})
    let calls=0
    await assert.rejects(async()=>peer.replaceKnowledge(owner,id,old.id,title,['新版'],()=>{
      if (++calls===2) throw new Error('已停用')
    }),/已停用/)
    assert.deepEqual(await db.knowledge(owner,id),[old,...occupied])
    assert.equal(await db.revision(owner),version)
    assert.deepEqual(await db.history(member,original.id),original)
    const attempts=await Promise.allSettled([db,peer].map(async (ws,i)=>
      ws.replaceKnowledge(owner,id,old.id,'新标题',['不同版本'+i])))
    assert.equal(attempts.filter(x=>x.status==='fulfilled').length,1)
    assert.ok(attempts.some(x=>x.status==='rejected' && x.reason.code==='KNOWLEDGE_CHANGED'))
    const current=await peer.knowledge(owner,id)
    assert.equal(current.length,occupied.length+1)
    assert.equal(current[0].edition,2)
    assert.deepEqual(current.slice(1),occupied)
  })

  test('模型等待期间换版，旧依据不得出站或提交', { timeout: 15_000 }, async t =>{
    let sent=false
    const {db,peer,owner,member,id}=await setup(t,async(_input,control)=>{
      await peer.replaceKnowledge(owner,id,source.id,title,['新的休假规则'])
      await control!.beforeSend!()
      sent=true
      return {text:'不能展示的结果'}
    })
    const source=await db.addKnowledge(owner,id,{title,content:'休假规则旧版'})
    await assert.rejects(db.turn(member,{employeeId:id,...ask}),{code:'CONTEXT_CHANGED'})
    assert.equal(sent,false)
    assert.deepEqual(await peer.conversations(member),[])
  })

  test('限制内容、段数与总长，后段有误时前段也不能入库', { timeout: 15_000 }, async t => {
    const { db, owner, id } = await setup(t)
    const revision = await db.revision(owner)
    const invalid = { status: 400, code: 'INVALID_INPUT' }
    for (const parts of [[], new Array(1), ['正常', ''], ['正常', '空\0值'], ['a'.repeat(12001)],
      [1], '正文', [' '.repeat(12000) + 'x'], Array(25).fill('文'), Array(11).fill('字'.repeat(12000))]) {
      await assert.rejects(async () => db.importKnowledge(owner, id, title, parts as string[]), invalid)
    }
    await assert.rejects(async () => db.importKnowledge(owner, id, '字'.repeat(107), ['正常']), invalid)
    assert.equal(await db.revision(owner), revision)
    assert.deepEqual(await db.knowledge(owner, id), [])
    const max = Array(24).fill('字'.repeat(5000))
    const list = await db.importKnowledge(owner, id, '字'.repeat(106), max)
    assert.equal(list.length, 24)
    assert.deepEqual((await db.knowledge(owner, id)).map(r => r.id), list.map(r => r.id))
  })
})

test('PostgreSQL / 保存开场设置和文档后重启，手工知识保留，导入去重', async t => {
  const url = testUrl()
  const actor = { tenantId: randomUUID(), userId: 'u' }
  const first = new PgWorkspace(url, async () => ({ text: '测试' }))
  t.after(() => first.close())
  const { id, profileVersion } = await first.createEmployee(actor, profile)
  const manual = await first.addKnowledge(actor, id, { title: '手工', content: '原内容' })
  const welcome = { ...profile, welcome: '欢迎', starters: ['咨询'] }
  const saved = await first.updateEmployee(actor, id, welcome, profileVersion)
  const parts = await first.importKnowledge(actor, id, title, text)
  await first.close()
  const second = new PgWorkspace(url, async () => ({ text: '测试' }))
  try {
    assert.deepEqual(await second.employees(actor), [{ id, profileVersion: saved.profileVersion, ...welcome }])
    assert.deepEqual(await second.importKnowledge(actor, id, title, text), parts)
    assert.deepEqual(await second.knowledge(actor, id), [...parts, manual])
  } finally { await second.close() }
})
