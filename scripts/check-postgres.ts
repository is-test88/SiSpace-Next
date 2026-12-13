// 只在新建的本机临时集群中运行。忽略应用数据库地址，保留本机安装的 PostgreSQL 工具。
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { globSync, mkdtempSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { Client } from 'pg'
import { migrate, upgrade } from '../postgres/migrate.ts'
import { PostgresState, stateLabel } from '../postgres/state.ts'
import { workspaceLabel } from '../postgres/database.ts'
import { PgWorkspace,legacySchema,publishedSchema } from '../tests/publication-fixture.ts'
import { createAnswer } from '../runtime/index.ts'
import assert from 'node:assert/strict'

import { temporaryCluster, withClusterCleanup } from '../postgres/temporary.ts'

// 旧工作区的整库样本同时还原到当时的状态版本。
const stateV8 = `DROP TABLE sispace_state.synthetic_requests,sispace_state.synthetic_applications,
  sispace_state.synthetic_events,sispace_state.synthetic_actions;
  COMMENT ON SCHEMA sispace_state IS 'SiSpace Next / PostgreSQL state / 8';`
const stateV7 = stateV8 + `DROP TABLE sispace_state.proposal_requests;
  COMMENT ON SCHEMA sispace_state IS 'SiSpace Next / PostgreSQL state / 7';`
const stateV6 = stateV7 + `DROP TABLE sispace_state.private_handoffs;
  COMMENT ON SCHEMA sispace_state IS 'SiSpace Next / PostgreSQL state / 6';`
const stateV5 = stateV6 + `DROP TABLE sispace_state.private_dispatches,sispace_state.private_events,sispace_state.private_rooms;
  COMMENT ON SCHEMA sispace_state IS 'SiSpace Next / PostgreSQL state / 5';`
const stateV4 = stateV5 + `DROP TABLE sispace_state.team_runs,sispace_state.team_operations,sispace_state.teams;
  COMMENT ON SCHEMA sispace_state IS 'SiSpace Next / PostgreSQL state / 4';`
const stateV3 = stateV4 + `ALTER TABLE sispace_state.consultation_items DROP COLUMN binding;
  COMMENT ON SCHEMA sispace_state IS 'SiSpace Next / PostgreSQL state / 3';`
const stateV2 = stateV3 + `DROP TABLE sispace_state.workflow_procedure_receipts,sispace_state.workflow_procedures;
  COMMENT ON SCHEMA sispace_state IS 'SiSpace Next / PostgreSQL state / 2';`

const installed = process.argv.length === 3 && process.argv[2] === '--installed'
const selection = installed ? [] : process.argv.slice(2)
if (selection.some(path => !/^tests\/[A-Za-z0-9.-]+\.test\.ts$/.test(path))) throw Error('请指定 tests/ 下的测试文件')
process.umask(0o077)
const cluster = await temporaryCluster(installed ? 'installed' : 'source')
const { bootstrap, host, env, bin } = cluster
const password = randomBytes(24).toString('hex')
const key = randomBytes(8).toString('hex')
const role = 'pgunit_' + key
const database = 'sispace_test_' + key
const url = 'postgres://' + role + ':' + password + '@' + host + '/' + database
// 使用普通库属主演练旧图谱回填。超级用户只制备环境和核对物理行，避免 RLS 隐藏残留索引。
async function checkGraphUpgrade(provision: Client) {
  const name = database + '_upgrade'
  const user = 'migrator_' + key
  const pass = randomBytes(24).toString('hex')
  await provision.query("CREATE ROLE " + user + " LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '" + pass + "'")
  await provision.query('CREATE DATABASE ' + name + ' OWNER ' + user)
  const migration = 'postgres://' + user + ':' + pass + '@' + host + '/' + name
  const app = 'postgres://' + role + ':' + password + '@' + host + '/' + name
  await migrate(migration, role)
  const actor = {tenantId:'north',userId:'owner'}
  const member = {...actor,userId:'reader'}
  async function seed() {
    const before = new PgWorkspace(app, createAnswer())
    try {
      const {id} = await before.createEmployee(actor,{name:'演练顾问',instructions:'只使用合成资料'})
      await before.shareEmployee(actor,id,member)
      const quote = '异地参会依据差旅办法执行。'
      const doc = await before.addKnowledge(actor,id,{title:'参会规则',content:quote})
      const [source] = await before.publishGraph(actor,id,doc.id,{version:1,confirmed:true,facts:[
        {part:1,subject:'异地参会',relation:'governedBy',object:'差旅办法',aliases:['银杉行动'],quote},
      ]})
      return {id,source}
    } finally { await before.close() }
  }
  const {id,source} = await seed()
  const audit = new Client({connectionString:bootstrap + name})
  await audit.connect()
  try {
    async function checkSnapshotColumn(present: boolean) {
      const {rows} = await audit.query(`SELECT data_type,is_nullable,column_default FROM information_schema.columns
        WHERE table_schema='sispace' AND table_name='knowledge' AND column_name='previous_graph'`)
      assert.deepEqual(rows,present ? [{data_type:'jsonb',is_nullable:'YES',column_default:null}] : [])
      if (present) assert.equal((await audit.query('SELECT FROM sispace.knowledge WHERE previous_graph IS NOT NULL')).rowCount,0)
    }
    await checkSnapshotColumn(true)
    const keys = async () => (await audit.query('SELECT source,token FROM sispace.knowledge_keys ORDER BY token')).rows
    const policies = async () => (await audit.query(`SELECT tablename,policyname,roles,cmd,qual,with_check
      FROM pg_policies WHERE schemaname='sispace' ORDER BY tablename,policyname`)).rows
    const original = await keys()
    assert.ok(original.length)
    const expected = await policies()
    // 失败保持旧物理行，成功则整批隔离。重复升级不能损坏重审后的新物理行。
    const versions = async () => (await audit.query(`SELECT id, xmin::text AS version FROM sispace.knowledge
      UNION ALL SELECT source || token, xmin::text FROM sispace.knowledge_keys ORDER BY 1`)).rows
    const before = await versions()
    const label = async () => (await audit.query(`SELECT obj_description('sispace'::regnamespace,'pg_namespace') AS label`)).rows[0].label
    async function verifyUpgrade(rows: typeof before) {
      assert.deepEqual(await versions(),rows)
      for (let i=0;i<2;i++) {
        await upgrade(migration)
        assert.equal(await label(),workspaceLabel)
        await checkSnapshotColumn(true)
        assert.deepEqual(await versions(),[])
        assert.equal((await audit.query('SELECT FROM sispace.material_versions WHERE pending')).rowCount,1)
        assert.deepEqual(await policies(),expected)
      }
    }
    async function review(db:PgWorkspace) {
      const [r]=(await db.library(actor,id)).materials
      assert.ok(r.versions[0].pending)
      const previous=(await audit.query("SELECT snapshot->0->>'id' AS id FROM sispace.material_versions WHERE pending")).rows[0].id
      const saved=await db.saveDraft(actor,id,{kind:'restore',base:r,version:r.versions[0].generation})
      const check=await db.trial(actor,id,saved,'银杉行动')
      await db.publication(actor,id,{...saved,token:check.token,action:'publish',key:randomBytes(16).toString('hex'),confirmed:true,expanded:true},false)
      const [current]=await db.knowledge(actor,id)
      assert.notEqual(current.id,previous)
      return current
    }
    const indexed = 'SiSpace Next / PostgreSQL workspace / 2'
    const historySizes:number[] = []
    const service = new PgWorkspace(app, async input => {
      historySizes.push(input.history.length)
      return {text:'合成回答'}
    })
    try {
      const proposalTable='sispace_state.proposal_requests'
      const stateVersion=async()=> (await audit.query("SELECT obj_description('sispace_state'::regnamespace,'pg_namespace') AS label")).rows[0].label
      const rejectStartup=async()=>{
        assert.throws(()=>new PostgresState(app),/迁移/)
        const probe=new PgWorkspace(app,createAnswer())
        try { await assert.rejects(probe.revision(actor),/迁移/) } finally { await probe.close() }
      }
      assert.equal(await stateVersion(),stateLabel)
      await audit.query(stateV8)
      await rejectStartup()
      await audit.query('CREATE TABLE sispace_state.synthetic_events(occupied integer)')
      await assert.rejects(upgrade(migration),{code:'42P07'})
      assert.equal(await stateVersion(),'SiSpace Next / PostgreSQL state / 8')
      assert.equal((await audit.query("SELECT to_regclass('sispace_state.synthetic_actions') AS t")).rows[0].t,null)
      await audit.query('DROP TABLE sispace_state.synthetic_events')
      await upgrade(migration)
      await upgrade(migration)
      assert.equal(await stateVersion(),stateLabel)
      await audit.query('GRANT UPDATE ON sispace_state.synthetic_events TO '+role)
      await rejectStartup()
      await assert.rejects(upgrade(migration),/合成登记权限/)
      await audit.query('REVOKE UPDATE ON sispace_state.synthetic_events FROM '+role)
      await audit.query('ALTER TABLE sispace_state.synthetic_actions DROP CONSTRAINT synthetic_actions_tenant_business_key_key')
      await rejectStartup()
      await assert.rejects(upgrade(migration),/合成登记结构/)
      console.log('PostgreSQL /6 + /8 → /9 合成登记、升级回滚、重复执行、唯一键及最小权限拒绝通过。')
      await audit.query(stateV7)
      await rejectStartup()
      await audit.query('CREATE TABLE '+proposalTable+'(occupied integer)')
      await assert.rejects(upgrade(migration),{code:'42P07'})
      await audit.query('DROP TABLE '+proposalTable+'; ALTER TABLE sispace_state.private_handoffs RENAME COLUMN digest TO damaged')
      await assert.rejects(upgrade(migration),/私聊选择结构/)
      assert.equal((await audit.query('SELECT to_regclass($1) AS t',[proposalTable])).rows[0].t,null)
      assert.equal(await stateVersion(),'SiSpace Next / PostgreSQL state / 7')
      await audit.query('ALTER TABLE sispace_state.private_handoffs RENAME COLUMN damaged TO digest')
      await upgrade(migration)
      assert.equal(await stateVersion(),stateLabel)
      assert.equal(await label(),workspaceLabel)
      await audit.query('ALTER TABLE '+proposalTable+' DROP CONSTRAINT proposal_requests_pkey')
      await rejectStartup()
      await assert.rejects(upgrade(migration),/候选请求结构/)
      await audit.query('ALTER TABLE '+proposalTable+' ADD PRIMARY KEY(tenant,actor,request_id)')
      for (const privilege of ['SELECT','UPDATE(digest)','DELETE','TRUNCATE']) {
        await audit.query('GRANT '+privilege+' ON '+proposalTable+' TO '+role)
        await rejectStartup()
        await assert.rejects(upgrade(migration),/候选请求权限/)
        await audit.query('REVOKE '+privilege+' ON '+proposalTable+' FROM '+role)
      }
      await audit.query('REVOKE INSERT ON '+proposalTable+' FROM '+role)
      await rejectStartup()
      await audit.query('GRANT INSERT ON '+proposalTable+' TO '+role)
      const input={mode:'dsh',confirmed:true,requestId:'8675f633-f1a8-45b6-b902-c261aa70b559'}
      const extract=(db:PgWorkspace)=>db.proposeGraph(actor,id,source.id,'dsh',input,()=>true,new AbortController().signal)
      let calls=0
      const candidate=new PgWorkspace(app,async()=>{calls++;return {text:'{"facts":[]}'}})
      try {
        await candidate.proposeGraph(actor,id,source.id,'offline',{...input,mode:'offline'},()=>true,new AbortController().signal)
        assert.equal((await audit.query('SELECT FROM '+proposalTable)).rowCount,0)
        await extract(candidate)
      } finally { await candidate.close() }
      const receipts=async()=> (await audit.query('SELECT * FROM '+proposalTable)).rows
      const saved=await receipts()
      assert.equal(saved.length,1)
      assert.deepEqual(Object.keys(saved[0]),['tenant','actor','request_id','digest','created'])
      assert.match(saved[0].digest,/^[a-f0-9]{64}$/)
      assert.equal(saved[0].request_id,input.requestId)
      await upgrade(migration)
      await upgrade(migration)
      const reopened=new PgWorkspace(app,async()=>{calls++;return {text:'{"facts":[]}'}})
      try { await assert.rejects(extract(reopened),{code:'PROPOSAL_USED'}) } finally { await reopened.close() }
      assert.equal(calls,1)
      assert.deepEqual(await receipts(),saved)
      console.log('PostgreSQL /6 + /7 → /8 候选占位、重复升级、回滚、启动和仅追加权限通过。')
      await audit.query(stateV5 + `INSERT INTO sispace_state.inbox(id,room,owner,digest,state,worker,deadline,receipt)
        VALUES('old','room','owner','digest','sent','worker',1,'original');
        CREATE TABLE sispace_state.private_dispatches(occupied integer)`)
      assert.throws(() => new PostgresState(app), /迁移/)
      await assert.rejects(upgrade(migration),{code:'42P07'})
      assert.deepEqual((await audit.query(`SELECT to_regclass('sispace_state.private_rooms') AS room,
        to_regclass('sispace_state.private_events') AS events,
        obj_description('sispace_state'::regnamespace,'pg_namespace') AS label`)).rows,
        [{room:null,events:null,label:'SiSpace Next / PostgreSQL state / 5'}])
      await audit.query('DROP TABLE sispace_state.private_dispatches')
      for (let i=0;i<2;i++) {
        await upgrade(migration)
        new PostgresState(app).close()
        assert.deepEqual((await audit.query('SELECT id,digest,receipt FROM sispace_state.inbox')).rows,
          [{id:'old',digest:'digest',receipt:'original'}])
        assert.equal((await audit.query('SELECT FROM sispace_state.private_rooms')).rowCount,0)
      }
      await audit.query('ALTER TABLE sispace_state.private_dispatches DROP CONSTRAINT private_dispatches_room_key')
      assert.throws(() => new PostgresState(app), /迁移/)
      await assert.rejects(upgrade(migration),/私聊选择结构/)
      await audit.query('ALTER TABLE sispace_state.private_dispatches ADD UNIQUE(room)')
      await audit.query(stateV6 + `
        INSERT INTO sispace_state.private_rooms VALUES ('selected','actor',1,'a','rev','thread'),('paused','actor',2,NULL,'',NULL);
        INSERT INTO sispace_state.private_events VALUES ('q','paused','actor',1,'ask','a','hash',1),
          ('pause','paused','actor',2,'pause',NULL,'control',2);
        INSERT INTO sispace_state.inbox(id,room,owner,digest,state,worker,deadline)
          VALUES('q','paused','owner','hash','review','worker',1);
        INSERT INTO sispace_state.private_dispatches VALUES('q','paused');
        CREATE TABLE sispace_state.private_handoffs(occupied integer)`)
      assert.throws(()=>new PostgresState(app),/迁移/)
      await assert.rejects(upgrade(migration),{code:'42P07'})
      assert.equal((await audit.query("SELECT obj_description('sispace_state'::regnamespace,'pg_namespace') AS label")).rows[0].label,
        'SiSpace Next / PostgreSQL state / 6')
      await audit.query('DROP TABLE sispace_state.private_handoffs')
      for (let i=0;i<2;i++) {
        await upgrade(migration)
        new PostgresState(app).close()
        assert.equal((await audit.query('SELECT FROM sispace_state.private_handoffs')).rowCount,0)
        assert.deepEqual((await audit.query(`SELECT p.room,p.version,p.thread,e.digest,i.state FROM sispace_state.private_rooms p
          LEFT JOIN sispace_state.private_dispatches d USING(room) LEFT JOIN sispace_state.private_events e ON e.id=d.id
          LEFT JOIN sispace_state.inbox i ON i.id=d.id ORDER BY p.room`)).rows,[
          {room:'paused',version:2,thread:null,digest:'hash',state:'review'},
          {room:'selected',version:1,thread:'thread',digest:null,state:null}])
      }
      await audit.query('ALTER TABLE sispace_state.private_handoffs DROP CONSTRAINT private_handoffs_room_version_key')
      assert.throws(()=>new PostgresState(app),/迁移/)
      await assert.rejects(upgrade(migration),/私聊选择结构/)
      await audit.query('ALTER TABLE sispace_state.private_handoffs ADD UNIQUE(room,version)')
      await audit.query('GRANT UPDATE ON sispace_state.private_handoffs TO "'+role+'"')
      await assert.rejects(upgrade(migration),/私聊选择权限/)
      await audit.query('REVOKE UPDATE ON sispace_state.private_handoffs FROM "'+role+'"')
      await audit.query(stateV4 + 'CREATE TABLE sispace_state.team_runs(occupied integer)')
      await assert.rejects(upgrade(migration),{code:'42P07'})
      assert.equal((await audit.query("SELECT to_regclass('sispace_state.teams') AS t")).rows[0].t,null)
      await audit.query('DROP TABLE sispace_state.team_runs')
      await upgrade(migration)
      await upgrade(migration)
      await audit.query('ALTER TABLE sispace_state.team_runs RENAME COLUMN slots TO damaged')
      assert.throws(()=>new PostgresState(app),/迁移/)
      await assert.rejects(upgrade(migration),/团队结构异常/)
      await audit.query('ALTER TABLE sispace_state.team_runs RENAME COLUMN damaged TO slots')
      // /3 没有分项绑定，不从当前员工反推。增列后的探针失败须连同 DDL 一起回滚。
      await audit.query(stateV3 + `
        INSERT INTO sispace_state.consultations VALUES('old','org','user','key','digest',1,2);
        INSERT INTO sispace_state.consultation_items VALUES
          ('old',0,'one','review',NULL),('old',1,'two','ready','original');
        ALTER TABLE sispace_state.workflow_procedures RENAME COLUMN updated TO held_updated`)
      assert.throws(()=>new PostgresState(app),/迁移/)
      await assert.rejects(service.revision(actor),/已标记/)
      await assert.rejects(upgrade(migration),/结构异常/)
      assert.equal((await audit.query(`SELECT obj_description('sispace_state'::regnamespace,'pg_namespace') AS label`)).rows[0].label,
        'SiSpace Next / PostgreSQL state / 3')
      await assert.rejects(audit.query('SELECT binding FROM sispace_state.consultation_items'),{code:'42703'})
      await audit.query('ALTER TABLE sispace_state.workflow_procedures RENAME COLUMN held_updated TO updated')
      await upgrade(migration)
      await upgrade(migration)
      assert.deepEqual((await audit.query(`SELECT status,thread,binding FROM sispace_state.consultation_items
        WHERE runId='old' ORDER BY position`)).rows,[
        {status:'review',thread:null,binding:null},{status:'ready',thread:'original',binding:null}])
      await assert.rejects(audit.query("UPDATE sispace_state.consultation_items SET binding='invalid'"),{code:'23514'})
      await audit.query("ALTER TABLE sispace_state.consultation_items ALTER COLUMN binding SET DEFAULT repeat('0',64)")
      assert.throws(()=>new PostgresState(app),/迁移/)
      await assert.rejects(upgrade(migration),/绑定结构异常/)
      await audit.query('ALTER TABLE sispace_state.consultation_items ALTER COLUMN binding DROP DEFAULT')
      new PostgresState(app).close()
      console.log('PostgreSQL /6 + /3 协作升级、旧行匿名、重复执行、失败回滚及异常默认值拒绝通过。')
      // /6 + /2 必须只补状态表。第二张表冲突时，第一张表和标记一起回滚。
      await audit.query(stateV2)
      assert.throws(()=>new PostgresState(app),/迁移/)
      await assert.rejects(service.revision(actor),/已标记/)
      await audit.query('CREATE TABLE sispace_state.workflow_procedure_receipts (occupied integer)')
      await assert.rejects(upgrade(migration),{code:'42P07'})
      assert.deepEqual((await audit.query(`SELECT to_regclass('sispace_state.workflow_procedures') AS draft,
        obj_description('sispace_state'::regnamespace,'pg_namespace') AS label`)).rows,
        [{draft:null,label:'SiSpace Next / PostgreSQL state / 2'}])
      await audit.query('DROP TABLE sispace_state.workflow_procedure_receipts')
      await upgrade(migration)
      await upgrade(migration)
      assert.equal(await label(),workspaceLabel)
      assert.equal((await audit.query("SELECT obj_description('sispace_state'::regnamespace,'pg_namespace') AS label")).rows[0].label,stateLabel)
      assert.deepEqual(await versions(),before)
      new PostgresState(app).close()
      const restricted=new Client({connectionString:app})
      await restricted.connect()
      try {
        for (const statement of ['DELETE FROM sispace_state.workflow_procedures WHERE false',
          'DELETE FROM sispace_state.workflow_procedure_receipts WHERE false',
          'UPDATE sispace_state.workflow_procedure_receipts SET revision=revision WHERE false'])
          await assert.rejects(restricted.query(statement),{code:'42501'})
      } finally {await restricted.end()}
      await audit.query('ALTER TABLE sispace_state.workflow_procedures RENAME COLUMN updated TO held_updated')
      assert.throws(()=>new PostgresState(app),/迁移/)
      await assert.rejects(upgrade(migration),/结构异常/)
      await audit.query('ALTER TABLE sispace_state.workflow_procedures RENAME COLUMN held_updated TO updated')
      await audit.query(`GRANT UPDATE ON sispace_state.workflow_procedure_receipts TO "${role}"`)
      assert.throws(()=>new PostgresState(app),/迁移/)
      await assert.rejects(upgrade(migration),/权限异常/)
      await audit.query(`REVOKE UPDATE ON sispace_state.workflow_procedure_receipts FROM "${role}"`)
      await upgrade(migration)
      console.log('PostgreSQL /6 + /2 草稿升级、冲突回滚、结构与最小权限核验通过。')
      const history = await service.turn(member,{employeeId:id,requestId:'before',text:'银杉行动'})
      // /5 已经发布的原文、原键和私聊不能重新审核或回填。探针失败须回滚整段 DDL。
      const published = 'SiSpace Next / PostgreSQL workspace / 5'
      await audit.query(`COMMENT ON SCHEMA sispace IS '${published}'`)
      assert.throws(()=>new PostgresState(app),/迁移/)
      await assert.rejects(upgrade(migration),/不匹配/)
      await audit.query(`${stateV2}${publishedSchema} COMMENT ON SCHEMA sispace IS '${published}';
        ALTER TABLE sispace_state.workflow_forms RENAME TO held_forms`)
      await assert.rejects(service.history(member,history.id), /已标记/)
      await assert.rejects(upgrade(app), /原所有者/)
      await assert.rejects(upgrade(migration), {code:'42P01'})
      assert.equal(await label(),published)
      assert.equal((await audit.query("SELECT to_regclass('sispace.draft_successor') ix")).rows[0].ix,null)
      await audit.query('ALTER TABLE sispace_state.held_forms RENAME TO workflow_forms')
      await upgrade(migration)
      await upgrade(migration)
      assert.deepEqual(await versions(),before)
      assert.deepEqual(await service.turn(member,{employeeId:id,requestId:'before',text:'银杉行动'}),history)
      assert.equal((await audit.query('SELECT FROM sispace.turns WHERE draft_scope IS NOT NULL')).rowCount,0)
      // /2 的问题前缀只是普通文字，升级后旧答被隐藏，不能作为已核验的上下文。
      const text = '【范围：北京】银杉行动'
      await audit.query('UPDATE sispace.turns SET question=$1 WHERE chat=$2',[text,history.id])
      history.messages[0].text = text
      await audit.query(`${stateV2}${legacySchema} ALTER TABLE sispace.knowledge DROP COLUMN previous_graph;
        COMMENT ON SCHEMA sispace IS '${indexed}'`)
      await assert.rejects(service.revision(actor), /已标记/)
      await assert.rejects(upgrade(app), /原所有者/)
      await audit.query("COMMENT ON SCHEMA sispace_state IS 'SiSpace Next / PostgreSQL state / 1'")
      await assert.rejects(upgrade(migration), /不匹配/)
      await audit.query(`COMMENT ON SCHEMA sispace_state IS 'SiSpace Next / PostgreSQL state / 2';
        ALTER TABLE sispace.knowledge_keys RENAME TO reserved_keys`)
      await assert.rejects(upgrade(migration), {code:'42P01'})
      assert.equal(await label(),indexed)
      await checkSnapshotColumn(false)
      await audit.query(`ALTER TABLE sispace.reserved_keys RENAME TO knowledge_keys;
        ALTER TABLE sispace.knowledge RENAME COLUMN graph_revision TO reserved_revision`)
      await assert.rejects(upgrade(migration), {code:'42703'})
      assert.equal(await label(),indexed)
      await checkSnapshotColumn(false)
      await audit.query('ALTER TABLE sispace.knowledge RENAME COLUMN reserved_revision TO graph_revision')
      await verifyUpgrade(before)
      assert.equal((await service.history(member,history.id)).messages[1].redacted,true)
      const reviewed=await review(service)
      assert.deepEqual((await keys()).map(k=>k.token),original.map(k=>k.token))
      const result = await service.turn(member,{employeeId:id,requestId:'after',text:'银杉行动'})
      assert.deepEqual(result.messages[1].sources.map(s=>s.id),[reviewed.id])
      const local = await service.addKnowledge(actor,id,{title:'北京参会规则',content:'北京。' + source.content})
      const [scoped] = await service.publishGraph(actor,id,local.id,{version:1,confirmed:true,
        facts:[{...source.graph!.facts[0],part:1,scope:'北京'}]})
      const reply = await service.turn(member,{employeeId:id,conversationId:history.id,requestId:'scoped',text})
      assert.deepEqual(historySizes,[0,0,0],'旧版字面前缀不能作为同范围咨询的证明')
      assert.deepEqual(reply.messages.at(-1)?.sources.map(s=>s.id),[scoped.id])
      // /3 已有范围标注和引用。状态表不完整时也要保持旧标记，修复后可原样升级。
      await service.revokeKnowledge(actor,id,reviewed.id)
      const scopedRows = await versions()
      const scopedLabel = 'SiSpace Next / PostgreSQL workspace / 3'
      await audit.query(`${stateV2}${legacySchema} COMMENT ON SCHEMA sispace IS '${scopedLabel}';
        ALTER TABLE sispace.knowledge DROP COLUMN previous_graph;
        ALTER TABLE sispace_state.workflow_forms RENAME TO reserved_forms`)
      await assert.rejects(service.revision(actor), /已标记/)
      await assert.rejects(upgrade(migration), {code:'42P01'})
      assert.equal(await label(),scopedLabel)
      await checkSnapshotColumn(false)
      await audit.query('ALTER TABLE sispace_state.reserved_forms RENAME TO workflow_forms')
      await verifyUpgrade(scopedRows)
      assert.ok((await service.history(member,history.id)).messages.filter(m=>m.role==='assistant').every(m=>m.redacted))
      const current=await review(service)
      const again = await service.turn(member,{employeeId:id,requestId:'after-scope-upgrade',text})
      assert.deepEqual(again.messages[1].sources.map(s=>s.id),[current.id])
      await assert.rejects(service.turn(member,{employeeId:id,requestId:'missing-scope',text:'银杉行动'}),
        {code:'KNOWLEDGE_AMBIGUOUS',scopes:['北京']})
      await service.revokeKnowledge(actor,id,current.id)
      assert.equal((await service.history(member,history.id)).messages[1].redacted,true)
      const plain=await service.addKnowledge(actor,id,source)
      const [old]=await service.publishGraph(actor,id,plain.id,{version:1,confirmed:true,
        facts:[{part:1,...source.graph!.facts[0]}]})
      await audit.query(`${stateV2}${legacySchema} COMMENT ON SCHEMA sispace IS 'SiSpace Next / PostgreSQL workspace / 4'`)
      await verifyUpgrade(await versions())
      assert.deepEqual((await audit.query("SELECT snapshot->0->'graph' AS graph FROM sispace.material_versions WHERE pending")).rows[0].graph,old.graph)
      const restored=await review(service)
      source.id=restored.id
    } finally { await service.close() }
    console.log('PostgreSQL 已建索引的工作区升级、版本保护、原始行和历史核验通过。')

    // /6 缺失快照列时，探针和重复升级都必须拒绝，不能伪造空快照掩盖数据丢失。
    await audit.query('ALTER TABLE sispace.knowledge DROP COLUMN previous_graph')
    const damaged = new PgWorkspace(app, createAnswer())
    try { await assert.rejects(damaged.revision(actor), {code:'42703'}) }
    finally { await damaged.close() }
    await assert.rejects(upgrade(migration), {code:'42703'})
    assert.equal(await label(),workspaceLabel)
    await checkSnapshotColumn(false)
    await audit.query(stateV2+legacySchema+"DROP TABLE sispace.knowledge_keys; COMMENT ON SCHEMA sispace IS 'SiSpace Next / PostgreSQL workspace / 1'")
    const outdated = new PgWorkspace(app, createAnswer())
    try { await assert.rejects(outdated.revision(actor), /已标记/) }
    finally { await outdated.close() }
    // 造一个无法理解的旧关系，确认中途失败时没有部分索引、临时策略或跨版标记。
    const changeRelation = (name: string) => audit.query(`UPDATE sispace.knowledge
      SET graph=jsonb_set(graph,'{facts,0,relation}',to_jsonb($1::text)) WHERE id=$2`,[name,source.id])
    await changeRelation('unknown')
    await assert.rejects(upgrade(migration), /未定义关系/)
    await checkSnapshotColumn(false)
    assert.deepEqual((await audit.query(`SELECT to_regclass('sispace.knowledge_keys') AS keys,
      obj_description('sispace'::regnamespace,'pg_namespace') AS label`)).rows,
      [{keys:null,label:'SiSpace Next / PostgreSQL workspace / 1'}])
    assert.ok(!(await policies()).some(p => p.policyname==='graph_migration'))
    await changeRelation('governedBy')
    for (let i = 0; i < 2; i++) {
      await upgrade(migration)
      await checkSnapshotColumn(true)
      assert.deepEqual(await keys(),[])
      assert.deepEqual(await policies(),expected)
      assert.equal((await audit.query(`SELECT FROM pg_class WHERE relrowsecurity AND relforcerowsecurity
        AND oid IN ('sispace.knowledge'::regclass,'sispace.knowledge_keys'::regclass)`)).rowCount,2)
    }
    const reviewDb=new PgWorkspace(app,createAnswer())
    try {
      source.id=(await review(reviewDb)).id
    } finally {await reviewDb.close()}
    const reindexed=await keys()
    assert.deepEqual(reindexed.map(k=>k.token),original.map(k=>k.token))
    const republished=await versions()
    // 仅模拟已保存的上一版。重复升级须原样保留，历史别名不进入查找索引。
    const snapshot = {version:1,facts:[{...source.graph!.facts[0],aliases:['旧称']}]}
    const setSnapshot = (value:unknown) => audit.query('UPDATE sispace.knowledge SET previous_graph=$1 WHERE id=$2',
      [JSON.stringify(value),source.id])
    for (const value of [{}, {version:1,facts:[]}, {...snapshot,version:2}])
      await assert.rejects(setSnapshot(value),{code:'23514'})
    await setSnapshot(snapshot)
    await upgrade(migration)
    assert.deepEqual((await audit.query('SELECT previous_graph FROM sispace.knowledge WHERE id=$1',[source.id])).rows,
      [{previous_graph:snapshot}])
    assert.deepEqual(await keys(),reindexed)
    assert.deepEqual((await versions()).filter(r=>r.id!==source.id),republished.filter(r=>r.id!==source.id))
    const after = new PgWorkspace(app, createAnswer())
    try {
      const result = await after.turn(member,{employeeId:id,requestId:'verify',text:'银杉行动'})
      assert.deepEqual(result.messages[1].sources.map(s=>s.id),[source.id])
      await after.revokeKnowledge(actor,id,source.id)
      assert.deepEqual(await keys(),[])
      assert.equal((await after.history(member,result.id)).messages[1].redacted,true)
    } finally { await after.close() }
  } finally { await audit.end() }
  console.log('PostgreSQL 普通属主升级、图谱索引回填、权限策略和级联撤回检查通过。')
}

await withClusterCleanup(async () => {
  const db = new Client({ connectionString: bootstrap + 'postgres' })
  await db.connect()
  try {
    console.log('临时 PostgreSQL', (await db.query('SHOW server_version')).rows[0].server_version)
    // 标识和密码只用本次生成的十六进制字符，不接受命令行或外部标识。
    await db.query("CREATE ROLE " + role + " LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '" + password + "'")
    await db.query('CREATE DATABASE ' + database)
    await checkGraphUpgrade(db)
  } finally { await db.end() }
  const adminUrl = bootstrap + database
  const owner = new Client({ connectionString: adminUrl })
  await owner.connect()
  try {
    await owner.query('CREATE TABLE public.unrelated(id integer)')
    await assert.rejects(migrate(adminUrl, role), /专用空库/)
    assert.equal((await owner.query("SELECT to_regnamespace('sispace') AS target")).rows[0].target, null)
    await owner.query('DROP TABLE public.unrelated')
    await migrate(adminUrl, role)
    await assert.rejects(migrate(adminUrl, role), /专用空库/)
    await assert.rejects(upgrade(url), /原所有者/)
    // 保留全部表、权限和列，只替换标识。已启动的实例下一次请求也要停下。
    const service = new PgWorkspace(url, createAnswer())
    const actor = { tenantId: 'north', userId: 'test' }
    try {
      await service.revision(actor)
      await owner.query("COMMENT ON SCHEMA sispace IS 'another workspace'")
      await assert.rejects(service.revision(actor), /已标记/)
      await owner.query(stateV2+legacySchema+'DROP TABLE sispace.knowledge_keys')
      await owner.query('ALTER TABLE sispace.guides DROP COLUMN model_id')
      await owner.query(`ALTER TABLE sispace.knowledge DROP COLUMN edition, DROP COLUMN revised_at,
        DROP COLUMN supersedes, DROP COLUMN graph, DROP COLUMN graph_revision, DROP COLUMN previous_graph`)
      await assert.rejects(upgrade(adminUrl), /已标记/)
      await owner.query('COMMENT ON SCHEMA sispace IS NULL')
      await assert.rejects(upgrade(adminUrl), /已标记/)
      assert.equal((await owner.query(`SELECT FROM information_schema.columns WHERE
        table_schema='sispace' AND table_name='guides' AND column_name='model_id'`)).rowCount, 0)
      await owner.query("COMMENT ON SCHEMA sispace IS 'SiSpace Next / PostgreSQL workspace / 1'")
      // 模拟统一库的首版标记，不能由 API 在读写中临时建表。
      await owner.query("DROP TABLE sispace_state.workflow_forms, sispace_state.schedule_calendars; " +
        "COMMENT ON SCHEMA sispace_state IS 'SiSpace Next / PostgreSQL state / 1'")
      assert.throws(() => new PostgresState(url), /迁移/)
      const outdated = new PgWorkspace(url, createAnswer())
      try { await assert.rejects(outdated.revision(actor), /已标记/) }
      finally { await outdated.close() }
      await upgrade(adminUrl)
      await upgrade(adminUrl)
      assert.equal((await owner.query("SELECT obj_description('sispace'::regnamespace,'pg_namespace') AS label")).rows[0].label,workspaceLabel)
      new PostgresState(url).close()
      await owner.query('SELECT FROM sispace_state.workflow_forms,sispace_state.schedule_calendars LIMIT 0')
      await owner.query('SELECT edition, revised_at, supersedes, graph, graph_revision, previous_graph FROM sispace.knowledge LIMIT 0')
      await service.revision(actor)
      console.log('PostgreSQL 专用空库、标识、角色和重复升级检查通过。')
    } finally { await service.close() }
  } finally { await owner.end() }
  const privileged = new PgWorkspace(bootstrap + database, createAnswer())
  try {
    await assert.rejects(privileged.revision({ tenantId: 'north', userId: 'lin' }), /低权限/)
  } finally { await privileged.close() }
  // 排程回放历史，恢复演练会处理在途任务。
  // 这些场景都可能执行全库清理或认领，必须与真实时钟的登录和调度进程分库。
  async function isolated() {
    const id = randomBytes(8).toString('hex')
    const pass = randomBytes(24).toString('hex')
    const user = 'pgunit_' + id
    const name = 'sispace_test_' + id
    const conn = new Client({connectionString: bootstrap + 'postgres'})
    await conn.connect()
    try {
      await conn.query("CREATE ROLE " + user + " LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '" + pass + "'")
      await conn.query('CREATE DATABASE ' + name)
    } finally { await conn.end() }
    await migrate(bootstrap + name, user)
    return 'postgres://' + user + ':' + pass + '@' + host + '/' + name
  }
  const fixtureKey = randomBytes(24).toString('hex')
  const creator = 'fixture_' + key
  const template = 'blank_' + key
  const factory = new Client({ connectionString:bootstrap + 'postgres' })
  await factory.connect()
  try {
    await factory.query("CREATE ROLE " + creator + " LOGIN CREATEDB NOSUPERUSER NOBYPASSRLS PASSWORD '" + fixtureKey + "'")
    await factory.query('CREATE DATABASE ' + template + ' OWNER ' + creator)
  } finally { await factory.end() }
  await migrate('postgres://' + creator + ':' + fixtureKey + '@' + host + '/' + template, role)
  // Darwin 的 /tmp 是符号链接。测试只在本次集群内创建规范路径，随集群一起清理。
  const testEnv = { ...env,
    ...(process.platform === 'darwin' ? { TMPDIR: mkdtempSync(join(realpathSync(env.HOME), 'test-')) } : {}),
    SISPACE_PG_FIXTURE_KEY: fixtureKey,
    SISPACE_PG_BIN:bin, SISPACE_PG_CALENDAR_URL: await isolated(),
    SISPACE_PG_RESTORE_URL: await isolated(), SISPACE_DSH_TEST: installed || process.env.SISPACE_DSH_TEST === '1' ? '1' : '0',
    SISPACE_PG_TEST: '1', SISPACE_PG_TEST_URL: url }
  // 已安装的发布目录不带 Vite、tsx、jsdom 等开发工具。
  const suites = ['stack','team','platform','sharing','http','business','channels','relay','integrations','schedules','collaboration','workflows','restore',
    'deployment','container','postgres','employee-db','routes-db','knowledge-db','knowledge-graph','knowledge-index',
    'knowledge-policy','knowledge-propose','knowledge-publication','ontology','startup','turn-stream']
  const paths = installed ? suites.map(s => 'tests/'+s+'.test.ts') : selection
  const pattern = 'tests/*.test.ts'
  console.log('使用独立 PostgreSQL 临时库验证' + (installed ? '安装包。' : '源码。'))
  function run(files: string[]) {
    execFileSync(process.execPath, [...installed ? [] : ['--import','tsx'], '--test','--test-concurrency=4',...files],
      {stdio:'inherit', env:testEnv})
  }
  // Linux 整库停服、体验重启和亚秒运行器检查不与其他文件并跑。只拆本次选中的文件。
  if (process.platform === 'linux') {
    const remaining = new Set(paths.length ? paths : globSync(pattern).filter(path => statSync(path).isFile()))
    assert.ok(remaining.size, '未找到 ' + pattern)
    for (const file of ['tests/pg-container.test.ts','tests/startup.test.ts','tests/runtime.test.ts']) {
      if (remaining.delete(file)) run([file])
    }
    // 空参数会让 node --test 重新发现整套测试。
    if (remaining.size) run([...remaining])
  } else run(paths.length ? paths : [pattern])
}, cluster.close)
