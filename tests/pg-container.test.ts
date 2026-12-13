import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from 'pg'
import { pgTask } from '../deployment/pg-container.ts'
import {legacySchema,publishedSchema} from './publication-fixture.ts'
import { PgWorkspace } from '../postgres/index.ts'
import { upgrade } from '../postgres/migrate.ts'
import { Directory } from '../identity/index.ts'
import {encodeSpec, examples} from '../workflows/procedure.ts'
import { PostgresState, outboxProbe, proposalProbe, privateRoomProbe, teamProbe, collaborationProbe, procedureProbe, stateLabel } from '../postgres/state.ts'
import { temporaryCluster } from '../postgres/temporary.ts'
import { createAnswer } from '../runtime/index.ts'
import { restoreArchive, sample, seal } from './fixtures/restore.ts'

function fixture(t?: TestContext) {
  const base = mkdtempSync(join(tmpdir(),'pgtest-'))
  const dir = join(base,'keys')
  mkdirSync(dir, {mode:0o700})
  t?.after(() => rmSync(base,{recursive:true, force:true}))
  const read = (name:string) => readFileSync(join(dir,name),'utf8').trim()
  return {base,dir,read}
}

test('容器密钥仅生成一次，权限、随机性和固定业务连接格式符合预期', async t => {
  const {dir,read} = fixture(t)
  chmodSync(dir, 0o755)
  await assert.rejects(pgTask('keys',dir))
  chmodSync(dir, 0o700)
  await pgTask('keys',dir)
  assert.deepEqual(readdirSync(dir).sort(), ['admin.key','app.key','app.url','owner.key'])
  for (const file of readdirSync(dir)) assert.equal(lstatSync(join(dir,file)).mode & 0o777,0o400)
  const values = ['admin.key','owner.key','app.key'].map(read)
  assert.ok(values.every(v => /^[a-f0-9]{64}$/.test(v)) && new Set(values).size === 3)
  assert.ok(read('app.url') === 'postgresql://sispace_app:'+values[2]+'@localhost/sispace?host=%2Fvar%2Frun%2Fpostgresql')
  const client = new Client({connectionString:read('app.url')})
  assert.equal(client.host,'/var/run/postgresql')
  assert.equal(client.database,'sispace')
  assert.equal(client.user,'sispace_app')
  await assert.rejects(pgTask('keys',dir))
  assert.ok(read('admin.key') === values[0])
  await assert.rejects(pgTask('reset',dir))
})

const yaml = readFileSync('compose.postgres.yaml','utf8')
test('本机容器只读共享套接字，不将数据卷、迁移口令与管理员口令交给应用', () => {
  const service = yaml.slice(yaml.indexOf('  app:\n'),yaml.indexOf('  postgres:\n    image:'))
  assert.match(service,/volumes:\n +-[ ]\*pg-client/)
  assert.doesNotMatch(service,/key|pg-data|password|run\/pg-/i)
  assert.match(yaml,/source: pg-socket\n  target: \/var\/run\/postgresql\n  read_only: true/)
  assert.doesNotMatch(yaml,/ports:|expose:|auth-local=trust|POSTGRES_PASSWORD:/)
  assert.match(yaml,/network_mode: none/)
  assert.match(yaml,/-c listen_addresses= /)
  assert.match(yaml,/--auth-local=scram-sha-256/)
  assert.doesNotMatch(yaml.slice(yaml.indexOf('  pg-upgrade:')), /admin\.key/)
})

// 只用本次创建的私有临时集群，不读取部署连接或现有数据库。显式指定 PostgreSQL 17 的 bin。
const bin = process.env.SISPACE_PG_BIN
const recoveryGuide = readFileSync('docs/recovery.md','utf8')

function runbook(name: string) {
  const start = '<!-- j1-'+name+' -->\n```sh\n'
  const section = recoveryGuide.split(start)
  assert.equal(section.length,2,'手册中必须保留唯一的 '+name+' 命令块')
  return section[1].split('\n```')[0]
}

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

type PgScenario = 'container' | 'runbook' | 'replication' | 'backup' | 'upgrades' | 'procedures'

test('恢复手册执行与启动相同的流程结构核验',()=>{
  assert.ok(runbook('sanitize').includes(outboxProbe))
  assert.ok(runbook('sanitize').includes(proposalProbe))
  assert.ok(runbook('sanitize').includes(procedureProbe))
  assert.ok(runbook('sanitize').includes(teamProbe))
  assert.ok(runbook('sanitize').includes(privateRoomProbe))
  assert.ok(runbook('sanitize').includes(collaborationProbe))
})

async function procedureSnapshot(url:string, seed:boolean) {
  const actor={tenantId:'north',userId:'fixture'}
  const directory=new Directory(new PostgresState(url))
  const workspace=new PgWorkspace(url,createAnswer())
  try {
    if(seed) directory.workflows.setAdmin(actor,true)
    const token=directory.loginFederated('https://login.example.org','fixture-01')
    const send=(body:Record<string,unknown>)=>directory.workflows.handle({
      directory,actor,user:directory.subject(actor),workspace,path:'',method:'POST',body,
      verify(){assert.deepEqual(directory.session(token)?.actor,actor)},authorized:()=>true,signal:new AbortController().signal,
    })
    const id='verification'
    const original={id,requestId:'version1',revision:0,spec:encodeSpec(examples[1])}
    const current={...original,requestId:'version2',revision:1,spec:encodeSpec(examples[0])}
    if(seed) {
      await send({...original,action:'saveProcedure'})
      await send({...current,action:'saveProcedure'})
    }
    assert.deepEqual(await send({action:'openProcedure',id}),{id,revision:2,spec:examples[0],issues:[]})
    for(const request of [original,current]) {
      assert.deepEqual(await send({...request,action:'procedureReceipt'}),{id,revision:request.revision+1,issues:[]})
    }
    assert.deepEqual(await send({...current,action:'procedureReceipt',requestId:'unknown'}),{id,revision:null})
    assert.deepEqual((await send({action:'trialProcedure',id,revision:2,sample:1}) as {path:string[]}).path,
      ['D','P','W','I','R','A'])
    return token
  } finally { directory.close(); await workspace.close() }
}


async function exerciseRestore(t: TestContext, scenario: PgScenario, source: Client, appUrl: string, ownerUrl: string,
  config: {host:string;port:number;user:string;password:string}, base: string) {
  // 父组取消会提前结算 t.test。等已经开始的回调退出后才允许停库。
  let firstFailure: Error | undefined
  async function subtest(name: string, check: () => Promise<void>) {
    t.signal.throwIfAborted()
    let running: Promise<void> | undefined
    try {
      await t.test(name, () => running = measured(scenario,'subtest',async()=>{
        await check()
        t.signal.throwIfAborted()
      }))
    } finally {
      // node:test 已记录每个失败，跑完独立子例后再向父组报告首错。
      try { await running } catch (error) { firstFailure ??= error as Error }
      t.signal.throwIfAborted()
    }
  }
  const original = 'sispace'
  const at = (url: string, database: string) => {
    const next = new URL(url)
    next.pathname = '/'+database
    return next.href
  }
  const sql = async <T>(database: string, use: (connection: Client) => Promise<T>) => {
    const db = new Client({...config,database})
    try { await db.connect(); return await use(db) }
    finally { await db.end() }
  }
  const empty = (database: string) => source.query('CREATE DATABASE '+database+' TEMPLATE template0')
  const labels = async (db: Client) => (await db.query(`SELECT nspname, obj_description(oid,'pg_namespace') AS label,
    pg_get_userbyid(nspowner) AS owner FROM pg_namespace
    WHERE nspname IN ('sispace','sispace_state') ORDER BY nspname`)).rows
  const column = async (db: Client) => (await db.query(`SELECT 1 FROM information_schema.columns
    WHERE table_schema='sispace' AND table_name='knowledge' AND column_name='previous_graph'`)).rowCount
  const drafting = async (db:Client) => (await db.query(`SELECT
    (SELECT count(*)::int FROM pg_attribute WHERE attrelid='sispace.turns'::regclass AND NOT attisdropped
      AND attname IN ('draft_id','draft_scope','draft_sources','draft_parent')) AS columns,
    to_regclass('sispace.draft_successor') IS NOT NULL AS successor`)).rows[0]
  const beforeDrafts={columns:0,successor:false}
  const withDrafts={columns:4,successor:true}
  const records = async (db: Client) => (await db.query(`SELECT
    (SELECT namespace FROM sispace_state.realm WHERE id=1) AS realm,
    (SELECT jsonb_agg(to_jsonb(k) ORDER BY id) FROM sispace.knowledge k) AS knowledge,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY serial_no) FROM sispace.turns r) AS turns,
    (SELECT jsonb_agg(to_jsonb(a) ORDER BY chat,id) FROM sispace.answers a) AS answers,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY tenant,uid,request_id) FROM sispace.requests r) AS requests,
    (SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM sispace_state.actions a) AS actions,
    (SELECT jsonb_agg(to_jsonb(i) ORDER BY rowid) FROM sispace_state.inbox i) AS inbox,
    (SELECT jsonb_agg(to_jsonb(c) ORDER BY scope,key) FROM sispace_state.calls c) AS calls,
    (SELECT jsonb_agg(to_jsonb(s) ORDER BY keyHash) FROM sispace_state.sessions s) AS sessions,
    (SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM sispace_state.schedules s) AS schedules,
    (SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM sispace_state.schedule_runs s) AS runs`)).rows[0]
  const env = {PATH:process.env.PATH,HOME:base,LANG:'C',LC_ALL:'C',PGPASSWORD:config.password,
    PGHOST:config.host,PGPORT:String(config.port),PGUSER:config.user}
  const dump = (database: string) => execFileSync(resolve(bin!,'pg_dump'),['-w','-Fc','-d',database],
    {env,timeout:10000,stdio:'pipe'})
  const args = (database: string) => ['-w','--single-transaction','--exit-on-error','-d',database]
  const restore = async (database: string, input: Buffer) => {
    execFileSync(resolve(bin!,'pg_restore'),args(database),
      {env,input,timeout:10000,stdio:['pipe','pipe','pipe']})
  }
  const phase = async (db: Client) => (await db.query(`SELECT setting FROM pg_db_role_setting s,
    unnest(s.setconfig) setting WHERE s.setdatabase = (SELECT oid FROM pg_database WHERE datname=current_database())
    AND s.setrole=0 AND split_part(setting,'=',1)='sispace_recovery.stage'`)).rows[0]?.setting
  async function register(database: string, input: Buffer, expected: Awaited<ReturnType<typeof labels>>) {
    const target = await source.query(`SELECT c.system_identifier::text AS system, d.oid::text AS oid
      FROM pg_control_system() c CROSS JOIN pg_database d WHERE d.datname=$1`,[database])
    assert.equal(target.rowCount,1)
    const file = join(base,database+'.dump')
    writeFileSync(file,input,{mode:0o600,flag:'wx'})
    const labelsFor = (values: typeof expected) => ({
      RESTORE_WORKSPACE_LABEL:values.find(row => row.nspname==='sispace')?.label,
      RESTORE_STATE_LABEL:values.find(row => row.nspname==='sispace_state')?.label,
    })
    const recovery = {...env,PATH:bin+':'+env.PATH,DUMP:file,RESTORE_TMP_DIR:base,
      RESTORE_SYSTEM_ID:target.rows[0].system,RESTORE_DB_OID:target.rows[0].oid,
      RESTORE_DB_NAME:database,RESTORE_ID:'j1-'+database,...labelsFor(expected)}
    const serviceFile = join(base,'j1-service.conf')
    function invoke(step: 'restore'|'sanitize', connected: string, changes = {},
      endpoint = config, connection = '') {
      writeFileSync(serviceFile,`[sispace_restore]\nhost=${endpoint.host}\nport=${endpoint.port}\nuser=${endpoint.user}\ndbname=${connected}\n`,{mode:0o600})
      const script = [runbook('connection'),connection,runbook('guard'),runbook(step)].join('\n')
      return execFileSync('/bin/sh',['-ec',script],{
        env:{...recovery,PGSERVICEFILE:serviceFile,PGPASSWORD:endpoint.password,...changes},
        timeout:10000,encoding:'utf8',stdio:['ignore','pipe','pipe'],
      })
    }
    return {invoke, labelsFor}
  }
  const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
  const dir = new Directory(new PostgresState(appUrl))
  try { dir.provisionFederated({tenantId:'north',userId:'fixture'},'合成账号','https://login.example.org','fixture-01') }
  finally { dir.close() }
  if (scenario==='procedures') {
    const token=await procedureSnapshot(appUrl,true)
    const target='j1_procedures'
    await source.query(`INSERT INTO sispace_state.consultations VALUES ('check','org','user','key','digest',1,2);
      INSERT INTO sispace_state.consultation_items VALUES
        ('check',0,'a','review',NULL,repeat('a',64)),('check',1,'b','waiting',NULL,NULL);
      INSERT INTO sispace_state.teams VALUES ('org','user','team',2,'','[]');
      INSERT INTO sispace_state.team_operations VALUES ('org','user','team','stop','digest',2);
      INSERT INTO sispace_state.team_runs VALUES ('org','user','team','check',1,'["a","b"]','preview')`)
    await source.query(`INSERT INTO sispace_state.private_rooms VALUES ('room','actor',3,'employee','revision','old');
      INSERT INTO sispace_state.private_events VALUES ('question','room','actor',3,'ask','employee','digest',1);
      INSERT INTO sispace_state.inbox(id,room,owner,digest,thread,state,worker,deadline)
        VALUES ('question','room','owner','digest','thread','pending','worker',1);
      INSERT INTO sispace_state.private_dispatches VALUES ('question','room');
      INSERT INTO sispace_state.private_rooms VALUES ('duty','actor',3,NULL,'',NULL);
      INSERT INTO sispace_state.private_handoffs VALUES ('r','duty','actor',2,'request','actor','d1',1),
        ('c','duty','actor',3,'claim','holder','d2',2)`)
    const reserve=`INSERT INTO sispace_state.proposal_requests
      VALUES ('north','fixture',gen_random_uuid(),repeat('a',64),clock_timestamp()) RETURNING *`
    const registration = async (id:string) => {
      await source.query(`WITH action AS (
        INSERT INTO sispace_state.synthetic_actions VALUES ('north',$1,$1,'fixture','snapshot',$1) RETURNING *
      ), application AS (
        INSERT INTO sispace_state.synthetic_applications SELECT tenant,first_ref,aid,'1' FROM action RETURNING *
      ), event AS (
        INSERT INTO sispace_state.synthetic_events SELECT tenant,aid,'v1' FROM action
      ) INSERT INTO sispace_state.synthetic_requests SELECT tenant,'fixture',ref,ref FROM application`,[id])
    }
    await registration('before')
    const snapshot=(await source.query(reserve)).rows
    const expected=await labels(source)
    assert.equal(expected.find(r=>r.nspname==='sispace_state')?.label,stateLabel)
    await empty(target)
    const candidate=await register(target,dump(original),expected)
    // 恢复点后的受理只在原库。没有独立核账证据，恢复演练不能重提该请求。
    await registration('after')
    const later=(await source.query(reserve)).rows[0]
    assert.match(candidate.invoke('restore',target),/恢复事务已提交/)
    await sql(target,db=>db.query('ALTER TABLE sispace_state.synthetic_events RENAME COLUMN aid TO damaged'))
    assert.throws(()=>candidate.invoke('sanitize',target),/合成登记结构不匹配/)
    assert.equal(await sql(target,phase),'sispace_recovery.stage=restored:j1-'+target)
    await sql(target,db=>db.query('ALTER TABLE sispace_state.synthetic_events RENAME COLUMN damaged TO aid'))
    await sql(target,db=>db.query('ALTER TABLE sispace_state.proposal_requests RENAME COLUMN digest TO damaged'))
    assert.throws(()=>candidate.invoke('sanitize',target),/候选请求结构不匹配/)
    assert.equal(await sql(target,phase),'sispace_recovery.stage=restored:j1-'+target)
    await sql(target,db=>db.query('ALTER TABLE sispace_state.proposal_requests RENAME COLUMN damaged TO digest'))
    await sql(target,db=>db.query('ALTER TABLE sispace_state.private_rooms RENAME COLUMN principal TO damaged'))
    assert.throws(()=>candidate.invoke('sanitize',target),/私聊房间、事件或发送占位结构不匹配/)
    assert.equal(await sql(target,phase),'sispace_recovery.stage=restored:j1-'+target)
    await sql(target,db=>db.query('ALTER TABLE sispace_state.private_rooms RENAME COLUMN damaged TO principal'))
    await sql(target,db=>db.query('ALTER TABLE sispace_state.team_runs RENAME COLUMN slots TO damaged'))
    assert.throws(()=>candidate.invoke('sanitize',target),/团队结构不匹配/)
    await sql(target,db=>db.query('ALTER TABLE sispace_state.team_runs RENAME COLUMN damaged TO slots'))
    await sql(target,db=>db.query('ALTER TABLE sispace_state.consultation_items RENAME COLUMN binding TO damaged'))
    assert.throws(()=>candidate.invoke('sanitize',target),/协作分项绑定结构不匹配/)
    assert.equal(await sql(target,phase),'sispace_recovery.stage=restored:j1-'+target)
    await sql(target,db=>db.query('ALTER TABLE sispace_state.consultation_items RENAME COLUMN damaged TO binding'))
    await sql(target,db=>db.query('ALTER TABLE sispace_state.workflow_procedure_receipts RENAME COLUMN digest TO damaged'))
    assert.throws(()=>candidate.invoke('sanitize',target),/流程草稿、回执字段或关联键不匹配/)
    assert.equal(await sql(target,phase),'sispace_recovery.stage=restored:j1-'+target)
    await sql(target,db=>db.query('ALTER TABLE sispace_state.workflow_procedure_receipts RENAME COLUMN damaged TO digest'))
    await upgrade(at(ownerUrl,target))
    await upgrade(at(ownerUrl,target))
    assert.match(candidate.invoke('sanitize',target),/恢复事务已提交/)
    const retained=await sql(target,async db=>(await db.query('SELECT * FROM sispace_state.proposal_requests')).rows)
    assert.deepEqual(retained,snapshot)
    const registrations=await sql(target,async db=>(await db.query(`SELECT command,aid,snapshot_version
      FROM sispace_state.synthetic_requests JOIN sispace_state.synthetic_applications USING(tenant,ref)
      JOIN sispace_state.synthetic_actions USING(tenant,aid) JOIN sispace_state.synthetic_events USING(tenant,aid)`)).rows)
    assert.deepEqual(registrations,[{command:'before',aid:'before',snapshot_version:'v1'}])
    assert.ok(!retained.some(row=>row.request_id===later.request_id))
    assert.match(recoveryGuide,/缺失窗口未核清前，保持远程候选提取停发/)
    const restored=at(appUrl,target)
    const directory=new Directory(new PostgresState(restored))
    try {assert.equal(directory.session(token),null)} finally {directory.close()}
    await procedureSnapshot(restored,false)
    assert.deepEqual(await sql(target,async db=>(await db.query(`SELECT h.action,h.version,p.version AS current
      FROM sispace_state.private_handoffs h JOIN sispace_state.private_rooms p USING(room)
      WHERE h.room='duty' ORDER BY h.version`)).rows),[
      {action:'request',version:2,current:4},{action:'claim',version:3,current:4},{action:'stop',version:4,current:4}])
    assert.deepEqual(await sql(target,async db=>(await db.query(`SELECT p.version,p.employee,p.thread,e.id,e.digest,i.state,i.receipt
      FROM sispace_state.private_rooms p JOIN sispace_state.private_dispatches d ON d.room=p.room
      JOIN sispace_state.private_events e ON e.room=p.room AND e.id=d.id
      JOIN sispace_state.inbox i ON i.id=e.id WHERE p.room='room'`)).rows),
      [{version:4,employee:null,thread:null,id:'question',digest:'digest',state:'review',receipt:null}])
    assert.deepEqual(await sql(target,async db=>(await db.query(`SELECT t.name,t.config,r.slots,o.version
      FROM sispace_state.teams t JOIN sispace_state.team_runs r USING(tenant,creator,id)
      JOIN sispace_state.team_operations o USING(tenant,creator,id) WHERE r.runId='check'`)).rows),
      [{name:'',config:'[]',slots:'["a","b"]',version:2}])
    assert.deepEqual(await sql(target,async db=>(await db.query(`SELECT status,binding FROM sispace_state.consultation_items
      WHERE runId='check' ORDER BY position`)).rows),[{status:'review',binding:'a'.repeat(64)},{status:'waiting',binding:null}])
    return
  }
  const session = await sample(appUrl,'seed')
  // 容器升级也保留原来的完整业务样本。
  if (scenario === 'container') return
  const sourceLabels = await labels(source)
  assert.equal(sourceLabels.find(r=>r.nspname==='sispace')?.label,'SiSpace Next / PostgreSQL workspace / 6')
  assert.deepEqual(await drafting(source),withDrafts)
  const sourceRecords = await records(source)
  const sampleSize = (await source.query(`SELECT
    (SELECT count(*)::int FROM sispace.employees) AS employees,
    (SELECT count(*)::int FROM sispace.knowledge) AS knowledge,
    (SELECT count(*)::int FROM sispace.chats) AS chats,
    (SELECT count(*)::int FROM sispace.turns) AS turns,
    pg_database_size(current_database())::int AS bytes`)).rows[0]
  const startedAt = new Date().toISOString()
  const start = performance.now()
  const raw = dump(original)
  const dumpMs = Math.round(performance.now()-start)
  const sha = digest(raw)
  const key = randomBytes(32)
  const archive = seal(raw,key)
  const sourceIntact = async () => {
    assert.deepEqual(await labels(source),sourceLabels)
    assert.deepEqual(await records(source),sourceRecords)
    assert.equal(digest(raw),sha)
    const live = new Directory(new PostgresState(appUrl))
    try { assert.deepEqual(live.session(session)?.actor,{tenantId:'north',userId:'fixture'}) }
    finally { live.close() }
  }

  async function runbookChecks() {
    await subtest('手册原命令拒绝错误实例、库、非空目标与错误阶段，只在验明后写入',async () => {
      const target = 'j1_guard', wrongDb = 'j1_wrong_db'
      await empty(target)
      await empty(wrongDb)
      const {invoke} = await register(target,raw,sourceLabels)
      const previous = execFileSync(resolve(bin!,'psql'),['-X','-At','-v','ON_ERROR_STOP=1','-d',original,
        '-c',"SELECT current_database(), to_regnamespace('sispace'), to_regnamespace('sispace_state')"],{env,encoding:'utf8',stdio:'pipe'})
      assert.equal(previous.trim(),'sispace|sispace|sispace_state','改前识别命令在含业务数据的错误目标返回成功')

      const other = await temporaryCluster()
      const otherUrl = new URL(other.bootstrap)
      const otherEndpoint = {host:otherUrl.hostname,port:Number(otherUrl.port),
        user:otherUrl.username,password:otherUrl.password}
      try {
        const db = new Client({...otherEndpoint,database:'postgres'})
        try { await db.connect(); await db.query('CREATE DATABASE j1_guard TEMPLATE template0') }
        finally { await db.end() }
        const sameName = new Client({...otherEndpoint,database:target})
        try {
          await sameName.connect()
          const otherIdentity = (await sameName.query(`SELECT c.system_identifier::text AS system, d.oid::text AS oid
            FROM pg_control_system() c CROSS JOIN pg_database d WHERE d.datname=current_database()`)).rows[0]
          // 用同名库自身的 OID，单独证明实例标识不符也会阻止写入。
          assert.throws(() => invoke('restore',target,{RESTORE_DB_OID:otherIdentity.oid},otherEndpoint),/实例、库名、库 OID/)
          assert.deepEqual(await labels(sameName),[])
          assert.equal(await phase(sameName),undefined)
        } finally { await sameName.end() }
      } finally { other.close() }

      assert.throws(() => invoke('restore',wrongDb),/实例、库名、库 OID/)
      assert.deepEqual(await sql(wrongDb,labels),[])
      assert.equal(await sql(wrongDb,phase),undefined)
      assert.throws(() => invoke('restore',target,{RESTORE_DB_OID:'0'}),/实例、库名、库 OID/)
      const disconnected = `CREATE SUBSCRIPTION j1_offline
        CONNECTION 'host=127.0.0.1 port=1 password=j1-not-for-output'
        PUBLICATION j1_offline WITH (connect=false, enabled=false, slot_name=NONE)`
      await sql(wrongDb,db => db.query(disconnected))
      await sql(target,db => db.query(disconnected))
      assert.throws(() => invoke('restore',target),(error:unknown) => {
        assert.ok(error instanceof Error)
        assert.match(error.message,/目标库存在逻辑复制配置/)
        assert.doesNotMatch(error.message,/j1-not-for-output/)
        return true
      })
      assert.deepEqual(await sql(target,labels),[])
      assert.equal(await sql(target,phase),undefined)
      await sql(target,db => db.query('DROP SUBSCRIPTION j1_offline'))
      await sql(target,db => db.query('CREATE TABLE public.j1_existing (n int); INSERT INTO public.j1_existing VALUES (42)'))
      assert.throws(() => invoke('restore',target),/目标库非空/)
      await sql(target,async db => {
        assert.deepEqual(await labels(db),[])
        assert.equal(await phase(db),undefined)
        assert.deepEqual((await db.query('SELECT n FROM public.j1_existing')).rows,[{n:42}])
        await db.query('DROP TABLE public.j1_existing')
      })
      assert.throws(() => invoke('restore',target,{},config,`restore_psql() {
        sed '/^COMMIT;$/,$d' | PGSERVICE=sispace_restore psql "$@"
      }`),/未收到提交标记/)
      assert.deepEqual(await sql(target,labels),[])
      assert.equal(await sql(target,phase),undefined)
      assert.match(invoke('restore',target),/恢复事务已提交/)
      assert.deepEqual(await sql(target,records),sourceRecords)
      assert.equal(await sql(target,phase),'sispace_recovery.stage=restored:j1-j1_guard')

      assert.throws(() => invoke('sanitize',original),/实例、库名、库 OID/)
      assert.throws(() => invoke('sanitize',target,{RESTORE_WORKSPACE_LABEL:'wrong'}),/双 schema 标记/)
      assert.throws(() => invoke('sanitize',target,{RESTORE_STATE_LABEL:'wrong'}),/双 schema 标记/)
      assert.throws(() => invoke('sanitize',target,{RESTORE_ID:'another-ticket'}),/本次还原尚未完成或已处理/)
      await sql(target,db => db.query('CREATE PUBLICATION j1_before_sanitize FOR ALL TABLES'))
      assert.throws(() => invoke('sanitize',target),/目标库存在逻辑复制配置/)
      assert.deepEqual(await sql(target,records),sourceRecords)
      assert.equal(await sql(target,phase),'sispace_recovery.stage=restored:j1-j1_guard')
      await sql(target,db => db.query('DROP PUBLICATION j1_before_sanitize'))
      // 登记为 /6 仍必须具备真实结构。校验失败不能触碰登录、排程、证据或阶段。
      for (const [breakSchema,repair] of [
        ['ALTER TABLE sispace.turns RENAME COLUMN draft_scope TO held_scope',
          'ALTER TABLE sispace.turns RENAME COLUMN held_scope TO draft_scope'],
        ['ALTER INDEX sispace.draft_successor RENAME TO held_successor',
          'ALTER INDEX sispace.held_successor RENAME TO draft_successor'],
        ['ALTER TABLE sispace.turns NO FORCE ROW LEVEL SECURITY',
          'ALTER TABLE sispace.turns FORCE ROW LEVEL SECURITY'],
      ]) {
        await sql(target,db=>db.query(breakSchema))
        assert.throws(()=>invoke('sanitize',target),/拟稿轮次结构不完整/)
        assert.equal(await sql(target,phase),'sispace_recovery.stage=restored:j1-j1_guard')
        await sql(target,db=>db.query(repair))
        assert.deepEqual(await sql(target,records),sourceRecords)
      }
      assert.match(invoke('sanitize',target),/恢复事务已提交/)
      assert.equal(await sql(target,phase),'sispace_recovery.stage=sanitized:j1-j1_guard')
      const sanitized = await sql(target,records)
      assert.equal(sanitized.knowledge,null)
      await sql(target,async db=>{
        const counts=await db.query(`SELECT (SELECT count(*)::int FROM sispace.knowledge_keys) AS keys,
          (SELECT count(*)::int FROM sispace.material_versions WHERE pending) AS pending,
          (SELECT count(*)::int FROM sispace.materials WHERE active IS NOT NULL OR checkpoint IS NOT NULL) AS active`)
        assert.deepEqual(counts.rows,[{keys:0,pending:2,active:0}])
      })
      assert.throws(() => invoke('sanitize',target),/本次还原尚未完成或已处理/)
      assert.deepEqual(await sql(target,records),sanitized)
      await sql(wrongDb,async db => {
        assert.equal((await db.query(`SELECT 1 FROM pg_subscription WHERE subdbid =
          (SELECT oid FROM pg_database WHERE datname=current_database()) AND NOT subenabled`)).rowCount,1)
        await db.query('DROP SUBSCRIPTION j1_offline')
      })
      await sample(at(appUrl,target),'verify','north','fixture-01',session,true)
      await sourceIntact()
    })
  }

  async function replicationChecks() {
    await subtest('手册拒绝仅含全表发布的目标与含发布的归档，提交前复查复制隔离',async () => {
      const target = 'j1_publication'
      await empty(target)
      const {invoke} = await register(target,raw,sourceLabels)
      const publications = async (db: Client) =>
        (await db.query('SELECT pubname,puballtables FROM pg_publication ORDER BY pubname')).rows
      const originalPublication = await sql(target,async db => {
        await db.query('CREATE PUBLICATION j1_unrelated FOR ALL TABLES')
        assert.equal((await db.query(`SELECT NOT EXISTS (SELECT FROM pg_namespace
          WHERE nspname NOT IN ('pg_catalog','pg_toast','information_schema','public'))
          AND NOT EXISTS (SELECT FROM pg_depend WHERE objid >= 16384) AS empty`)).rows[0].empty,true,
        '改前的空库判断会漏过单独存在的全表发布')
        return publications(db)
      })
      assert.deepEqual(originalPublication,[{pubname:'j1_unrelated',puballtables:true}])
      assert.throws(() => invoke('restore',target),/目标库存在逻辑复制配置/)
      assert.deepEqual(await sql(target,labels),[])
      assert.equal(await sql(target,phase),undefined)
      assert.deepEqual(await sql(target,publications),originalPublication)
      await sql(target,db => db.query('DROP PUBLICATION j1_unrelated'))
      assert.throws(() => invoke('restore',target,{},config,`restore_render() {
        pg_restore --exit-on-error --file=-
        printf '\\nCREATE PUBLICATION j1_during_restore FOR ALL TABLES;\\n'
      }`),/目标库存在逻辑复制配置/)
      assert.deepEqual(await sql(target,labels),[])
      assert.equal(await sql(target,phase),undefined)
      assert.deepEqual(await sql(target,publications),[])

      const archiveTarget = 'j1_archive_publication'
      await empty(archiveTarget)
      let withPublication: Buffer
      await source.query('CREATE PUBLICATION j1_in_archive FOR ALL TABLES')
      try { withPublication = dump(original) }
      finally { await source.query('DROP PUBLICATION j1_in_archive') }
      const blocked = await register(archiveTarget,withPublication,sourceLabels)
      assert.throws(() => blocked.invoke('restore',archiveTarget,{},config,
        "restore_psql() { printf '%s\\n' '数据库连接应尚未开始' >&2; exit 1; }"),/归档包含逻辑复制配置/)
      assert.deepEqual(await sql(archiveTarget,labels),[])
      assert.equal(await sql(archiveTarget,phase),undefined)
      assert.deepEqual(await sql(archiveTarget,publications),[])
      await sourceIntact()
    })
  }

  async function backupChecks() {
    await subtest('错误密钥、认证截断和篡改在恢复子进程启动前停止',async () => {
      let launches = 0
      const write = async () => { launches++ }
      const changed = Buffer.from(archive.data)
      changed[0] ^= 1
      await assert.rejects(restoreArchive(archive,Buffer.alloc(32),write))
      await assert.rejects(restoreArchive({...archive,data:archive.data.subarray(0,-1)},key,write))
      await assert.rejects(restoreArchive({...archive,data:changed},key,write))
      assert.equal(launches,0)
      await sourceIntact()
    })

    await subtest('真实转储截断、受控 ENOSPC 和子进程中断均保留原库与归档',async () => {
      await empty('j1_truncated')
      await assert.rejects(restore('j1_truncated',raw.subarray(0,Math.floor(raw.length/2))),
        /could not read|end of file/i)
      assert.deepEqual(await sql('j1_truncated',labels),[])
      await sourceIntact()

      await empty('j1_disk_full')
      // 索引在数据装载之后创建。在测试目标的 DDL 钩子注入 disk_full，不耗用磁盘空间。
      await sql('j1_disk_full',db => db.query(`CREATE FUNCTION public.j1_full() RETURNS event_trigger
        LANGUAGE plpgsql AS $$ BEGIN
          IF (SELECT count(*) FROM sispace.turns) <> 5 OR (SELECT count(*) FROM sispace_state.inbox) <> 2 THEN
            RAISE EXCEPTION 'J1 restore data not loaded';
          END IF;
          RAISE EXCEPTION 'J1 injected ENOSPC' USING ERRCODE='53100';
        END $$;
        CREATE EVENT TRIGGER j1_full ON ddl_command_start WHEN TAG IN ('CREATE INDEX')
        EXECUTE FUNCTION public.j1_full()`))
      await assert.rejects(restoreArchive(archive,key,bytes => restore('j1_disk_full',bytes)),/J1 injected ENOSPC/)
      assert.deepEqual(await sql('j1_disk_full',labels),[])
      await sourceIntact()

      await empty('j1_interrupted')
      await sql('j1_interrupted',async db => {
        // 等 PostgreSQL 到达装载后的索引步骤，再只终止本次 pg_restore 客户端。
        await db.query(`CREATE FUNCTION public.j1_wait() RETURNS event_trigger LANGUAGE plpgsql AS $$
          BEGIN PERFORM pg_advisory_xact_lock(18956,1); END $$;
          CREATE EVENT TRIGGER j1_wait ON ddl_command_start WHEN TAG IN ('CREATE INDEX')
          EXECUTE FUNCTION public.j1_wait();
          SELECT pg_advisory_lock(18956,1)`)
        const child = spawn(resolve(bin!,'pg_restore'),args('j1_interrupted'),
          {env:{...env,PGAPPNAME:'j1-interrupt'},stdio:['pipe','ignore','ignore']})
        const closed = once(child,'close')
        void closed.catch(() => {})
        child.stdin.on('error',error => { if ((error as NodeJS.ErrnoException).code !== 'EPIPE') child.kill() })
        child.stdin.end(raw)
        const waitFor = async (query: string) => {
          const until = performance.now()+8000
          do {
            if ((await db.query(query)).rows[0].ready === true) return
            await delay(25)
          } while (performance.now() < until)
          assert.fail('恢复子进程未到达预期的数据库状态')
        }
        try {
          await waitFor(`SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database()
            AND application_name='j1-interrupt' AND wait_event='advisory') AS ready`)
          assert.ok(child.kill('SIGKILL'))
          assert.deepEqual(await closed,[null,'SIGKILL'])
        } finally {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
          await db.query('SELECT pg_advisory_unlock(18956,1)')
          await closed
        }
        await waitFor(`SELECT NOT EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database()
          AND application_name='j1-interrupt') AS ready`)
        assert.deepEqual(await labels(db),[])
      })
      await sourceIntact()
    })

    await subtest('有效备份在全新空目标恢复，两套 schema 成套回读',async () => {
      await empty('j1_retry')
      assert.deepEqual(await sql('j1_retry',labels),[])
      const started = performance.now()
      await restoreArchive(archive,key,bytes => restore('j1_retry',bytes))
      const restoreMs = Math.round(performance.now()-started)
      await sql('j1_retry',async db => {
        assert.deepEqual(await labels(db),sourceLabels)
        assert.deepEqual(await records(db),sourceRecords)
      })
      const verify = performance.now()
      await sample(at(appUrl,'j1_retry'),'verify','north','fixture-01',session)
      t.diagnostic(`临时库样本 ${JSON.stringify(sampleSize)}。合成转储 ${raw.length} 字节，转储开始 ${startedAt}。pg_dump ${dumpMs} ms，单事务还原 ${restoreMs} ms，业务回读 ${Math.round(performance.now()-verify)} ms`)
      await sourceIntact()
    })
  }

  async function upgradeCandidates() {
    await subtest('/5 按原标记还原但拒绝清理，升级失败回滚，新候选保留发布和私聊再清理',async ()=>{
      const snapshot='j1_published',failed='j1_v5_failed',retry='j1_v5_retry'
      await empty(snapshot)
      await restore(snapshot,raw)
      const oldLabels=await sql(snapshot,async db=>{
        await db.query(stateV2+publishedSchema+"COMMENT ON SCHEMA sispace IS 'SiSpace Next / PostgreSQL workspace / 5'")
        assert.deepEqual(await drafting(db),beforeDrafts)
        return labels(db)
      })
      const prior=dump(snapshot)
      const saved=await sql(snapshot,records)
      await empty(failed)
      const candidate=await register(failed,prior,oldLabels)
      assert.match(candidate.invoke('restore',failed),/恢复事务已提交/)
      assert.throws(()=>candidate.invoke('sanitize',failed),/仅允许工作区 \/6/)
      assert.deepEqual(await sql(failed,records),saved)
      const outdated=new PgWorkspace(at(appUrl,failed),createAnswer())
      try { await assert.rejects(outdated.revision({tenantId:'north',userId:'fixture'}),/已标记/) }
      finally { await outdated.close() }
      await sql(failed,db=>db.query('ALTER TABLE sispace_state.workflow_forms RENAME TO held_forms'))
      await assert.rejects(upgrade(at(ownerUrl,failed)),{code:'42P01'})
      assert.deepEqual(await sql(failed,labels),oldLabels)
      assert.deepEqual(await sql(failed,drafting),beforeDrafts)
      assert.deepEqual(await sql(failed,records),saved)
      assert.equal(await sql(failed,phase),'sispace_recovery.stage=restored:j1-'+failed)
      await empty(retry)
      const clean=await register(retry,prior,oldLabels)
      assert.match(clean.invoke('restore',retry),/恢复事务已提交/)
      for (let n=0;n<2;n++) {
        await upgrade(at(ownerUrl,retry))
        assert.deepEqual(await sql(retry,labels),sourceLabels)
        assert.deepEqual(await sql(retry,drafting),withDrafts)
        assert.deepEqual(await sql(retry,records),sourceRecords)
      }
      assert.throws(()=>clean.invoke('sanitize',retry),/双 schema 标记/)
      assert.match(clean.invoke('sanitize',retry,clean.labelsFor(sourceLabels)),/恢复事务已提交/)
      assert.equal(await sql(retry,phase),'sispace_recovery.stage=sanitized:j1-'+retry)
      await sample(at(appUrl,retry),'verify','north','fixture-01',session,true)
      await sourceIntact()
    })

    await subtest('旧版候选升级中途失败原子回滚，重新恢复旧快照再升级',async () => {
      await empty('j1_old')
      await restoreArchive(archive,key,bytes => restore('j1_old',bytes))
      const oldLabels = await sql('j1_old',async db => {
        await db.query(`${stateV2}${legacySchema} ALTER TABLE sispace.knowledge DROP COLUMN previous_graph;
          COMMENT ON SCHEMA sispace IS 'SiSpace Next / PostgreSQL workspace / 3'`)
        return labels(db)
      })
      const oldRaw = dump('j1_old')
      const oldSha = digest(oldRaw)
      const oldRecords = await sql('j1_old',records)
      await empty('j1_upgrade_failed')
      await restore('j1_upgrade_failed',oldRaw)
      await sql('j1_upgrade_failed',db => db.query('ALTER TABLE sispace_state.workflow_forms RENAME TO j1_missing'))
      // /3 已执行工作区快照列 DDL，随后第二套 schema 探针失败。
      await assert.rejects(upgrade(at(ownerUrl,'j1_upgrade_failed')),{code:'42P01'})
      await sql('j1_upgrade_failed',async db => {
        assert.deepEqual(await labels(db),oldLabels)
        assert.equal(await column(db),0)
        assert.deepEqual(await drafting(db),beforeDrafts)
        assert.deepEqual(await records(db),oldRecords)
      })
      assert.deepEqual(await sql('j1_old',records),oldRecords)
      assert.equal(digest(oldRaw),oldSha)
      await empty('j1_upgrade_retry')
      const old = await register('j1_upgrade_retry',oldRaw,oldLabels)
      assert.match(old.invoke('restore','j1_upgrade_retry'),/恢复事务已提交/)
      await upgrade(at(ownerUrl,'j1_upgrade_retry'))
      await upgrade(at(ownerUrl,'j1_upgrade_retry'))
      const isolated={...sourceRecords,knowledge:null}
      await sql('j1_upgrade_retry',async db => {
        assert.deepEqual(await labels(db),sourceLabels)
        assert.equal(await column(db),1)
        assert.deepEqual(await drafting(db),withDrafts)
        assert.deepEqual(await records(db),isolated)
        const pending=await db.query(`SELECT tenant,employee,owner_id,material,generation,snapshot
          FROM sispace.material_versions WHERE pending ORDER BY material`)
        const originals=await sql('j1_old',async old=>old.query(`SELECT tenant,employee,owner_id,
          coalesce(document_id,id) AS material,max(edition) AS generation,
          jsonb_agg(jsonb_build_object('id',id,'title',title,'content',content,'graph',graph,
            'previousGraph',null,'documentId',document_id,'edition',edition,'revisedAt',revised_at)
            ORDER BY serial_no DESC) AS snapshot FROM sispace.knowledge
          GROUP BY tenant,employee,owner_id,coalesce(document_id,id) ORDER BY material`))
        assert.deepEqual(pending.rows,originals.rows)
        assert.equal((await db.query('SELECT FROM sispace.knowledge_keys')).rowCount,0)
      })
      assert.throws(() => old.invoke('sanitize','j1_upgrade_retry'),/双 schema 标记/)
      assert.deepEqual(await sql('j1_upgrade_retry',records),isolated)
      assert.match(old.invoke('sanitize','j1_upgrade_retry',old.labelsFor(sourceLabels)),/恢复事务已提交/)
      await sourceIntact()
    })
  }

  try {
    const checks = {runbook:runbookChecks, replication:replicationChecks, backup:backupChecks, upgrades:upgradeCandidates}
    await checks[scenario]()
    if (firstFailure) throw firstFailure
  } finally { key.fill(0) }
}

// 每个入口独立建库和清理，手册命令与故障注入可分别复验。
const pg17 = {skip: !bin || process.getuid?.() === 0 || process.platform !== 'linux', timeout: 45000}
test('PG17 Unix socket、SCRAM、空库保护、业务读写、可重复升级和撤销验证', pg17,
  t => exerciseCluster(t,'container'))
test('PG17 恢复手册原命令与目标、阶段保护', pg17,
  t => exerciseCluster(t,'runbook'))
test('PG17 恢复手册复制隔离', pg17,
  t => exerciseCluster(t,'replication'))
test('PG17 备份故障与新目标恢复', pg17,
  t => exerciseCluster(t,'backup'))
test('PG17 /5 和 /3 候选还原、升级回滚与空库重建', pg17,
  t => exerciseCluster(t,'upgrades'))

test('PG17 /6 + /9 整库还原、结构拒绝、同稿重开与原键核对',pg17,
  t=>exerciseCluster(t,'procedures'))

async function checkEmployeeIsolation(url: string) {
  const workspace = new PgWorkspace(url,createAnswer())
  const actor = {tenantId:'sample',userId:'owner'}
  try {
    await workspace.createEmployee(actor,{name:'测试',instructions:'仅回答获准的问题。'})
    assert.equal((await workspace.employees(actor)).length,1)
    assert.equal((await workspace.employees({...actor,tenantId:'other'})).length,0)
  } finally { await workspace.close() }
}

type Stage = 'initdb' | 'start' | 'exercise' | 'subtest' | 'fast-stop' | 'remove'

// 只保留本文件行号与有限类别。命令、stderr、SQL、断言值和异常链均不进入报告。
async function measured(scenario: PgScenario, stage: Stage, action: () => unknown) {
  const start = performance.now()
  const label = 'PG17 '+scenario+' '+stage
  const elapsed = () => Math.round(performance.now()-start)+' ms'
  try {
    await action()
  } catch (error) {
    const line = error instanceof Error && /\n +at [^\n]*\/tests\/pg-container\.test\.ts:(\d+):\d+\)?(?:\n|$)/.exec(error.stack ?? '')?.[1]
    const kind = error instanceof DOMException && error.name === 'AbortError' ? 'cancelled' :
      error instanceof assert.AssertionError ? 'assertion' :
      error instanceof Error && 'status' in error && Number.isInteger(error.status) ? 'exit '+error.status : 'error'
    const message = label+' failed '+elapsed()+' '+kind+(line ? ' pg-container.test.ts:'+line : '')
    console.error(message)
    throw new Error(message)
  }
  console.log(label+' ok '+elapsed())
}

async function rehearse(scenario: PgScenario, init: () => unknown, start: () => unknown,
  exercise: () => Promise<void>, stop: () => unknown, remove: () => unknown) {
  const began = performance.now()
  const failures: Error[] = []
  let removable = true
  let started = false
  try {
    await measured(scenario,'initdb',init)
    removable = false
    await measured(scenario,'start',start)
    started = true
    await measured(scenario,'exercise',exercise)
  } catch (error) { failures.push(error as Error) }
  // pg_ctl 超时后 postmaster 仍可能在写盘。启动或停库未确认时禁止递归删除。
  if (started) {
    try {
      await measured(scenario,'fast-stop',stop)
      removable = true
    } catch (error) { failures.push(error as Error) }
  }
  if (removable) {
    try { await measured(scenario,'remove',remove) }
    catch (error) { failures.push(error as Error) }
  }
  // 同步 pg_ctl 和目录清理会阻塞 Node 定时器，返回时仍须核对同一组预算。
  const total = performance.now()-began
  if (total > pg17.timeout) failures.push(new Error('PG17 '+scenario+' exceeded '+pg17.timeout+' ms ('+Math.round(total)+' ms)'))
  if (failures.length) throw new AggregateError(failures, failures.map(e=>e.message).join(' / '))
}

// 只认本轮关闭检查点和同一进程的完成记录，绝不回显日志行。
function shutdownCheckpoint(log: string) {
  const start = /\[(\d+)\] LOG:  checkpoint starting: shutdown immediate$/m.exec(log)
  if (!start) return 'unobserved'
  for (const line of log.slice(start.index).split('\n')) {
    if (!line.includes('['+start[1]+'] LOG:  checkpoint complete:')) continue
    const timing = /write=(\d+\.\d{3}) s, sync=(\d+\.\d{3}) s, total=(\d+\.\d{3}) s/.exec(line)
    if (timing) return 'write='+timing[1]+'s sync='+timing[2]+'s total='+timing[3]+'s'
  }
  return 'started, completion unobserved'
}

test('PG17 恢复和停库失败同时可查，未确认停库不删目录，诊断不带原文',async t=>{
  const marker = '[18] LOG:  checkpoint starting: shutdown immediate\n'
  const completed = ' LOG:  checkpoint complete: synthetic-body; write=0.101 s, sync=2.003 s, total=2.105 s; synthetic-secret'
  assert.equal(shutdownCheckpoint('[18]'+completed),'unobserved')
  assert.equal(shutdownCheckpoint(marker+'[19]'+completed),'started, completion unobserved')
  assert.equal(shutdownCheckpoint(marker+'[18]'+completed),'write=0.101s sync=2.003s total=2.105s')
  const output: string[] = []
  t.mock.method(console,'error',(line:string)=>output.push(line))
  t.mock.method(console,'log',(line:string)=>output.push(line))
  const calls: string[] = []
  const fail = () => { throw Object.assign(new Error('synthetic-secret'),{status:1,stderr:'synthetic-body'}) }
  const run = (work:()=>Promise<void>,stop:()=>void) => rehearse('backup',()=>{},()=>{},work,
    ()=>{calls.push('stop');stop()},()=>calls.push('remove'))
  await assert.rejects(run(async()=>assert.fail('synthetic-body'),fail),error=>{
    assert.ok(error instanceof AggregateError)
    assert.equal(error.errors.length,2)
    assert.match(error.message,/exercise failed \d+ ms assertion .*fast-stop failed \d+ ms exit 1/)
    assert.doesNotMatch(error.message,/synthetic/)
    return true
  })
  assert.deepEqual(calls,['stop'])
  await assert.rejects(run(async()=>{},fail),/fast-stop failed/)
  await assert.rejects(run(async()=>fail(),()=>{}),/exercise failed/)
  assert.deepEqual(calls,['stop','stop','stop','remove'])
  await assert.rejects(rehearse('backup',()=>{},fail,async()=>{},()=>calls.push('stop'),()=>calls.push('remove')),/start failed/)
  assert.deepEqual(calls,['stop','stop','stop','remove'])
  assert.match(output.join(' '),/exercise failed .*fast-stop failed/)
  assert.doesNotMatch(output.join(' '),/synthetic/)
})

async function exerciseCluster(t: TestContext, scenario: PgScenario) {
  const {dir,base,read} = fixture()
  const remove = () => rmSync(base,{recursive:true,force:true})
  const socket = join(base,'sock')
  const data = join(base,'data')
  const hba = join(base,'pg_hba.conf')
  const run = (tool:string,args:string[]) => execFileSync(resolve(bin!,tool),args,{
    env:{HOME:base, LANG:'C', LC_ALL:'C', PATH:process.env.PATH},stdio:['ignore','ignore','pipe'],
  })
  const ctl = (...args:string[]) => run('pg_ctl',['-D',data,'-w','-t','15',...args])
  const quote = (p:string) => "'" + p.replaceAll("'", "'\\''") + "'"
  await rehearse(scenario,async()=>{
    await pgTask('keys',dir)
    mkdirSync(socket, {mode:0o700})
    const rules = [...yaml.matchAll(/'(local [^']+ scram-sha-256)'/g)].map(m => m[1])
    assert.equal(rules.length,2)
    const targets = scenario === 'procedures' ? 'j1_procedures' : scenario === 'upgrades' ? 'j1_upgrade_failed,j1_upgrade_retry,j1_v5_failed,j1_v5_retry' : 'j1_guard,j1_retry'
    rules.push('local '+targets+' sispace_owner,sispace_app scram-sha-256')
    writeFileSync(hba, rules.join('\n')+'\n')
    run('initdb',['-D',data,'--no-locale','--encoding=UTF8','--auth-local=scram-sha-256',
      '--auth-host=scram-sha-256','-U','postgres','--pwfile',join(dir,'admin.key')])
  },()=>ctl('-l',join(base,'postgres.log'),'-o',
    '-c listen_addresses= -c unix_socket_directories='+quote(socket)+' -c unix_socket_permissions=0777 '+
    '-c password_encryption=scram-sha-256 -c hba_file='+quote(hba), 'start'),async()=>{
    t.signal.throwIfAborted()
    const config = {host: socket, port:5432, user:'postgres', password:read('admin.key')}
    const db = new Client({...config,database:'postgres'})
    await db.connect()
    try { await db.query('CREATE DATABASE sispace') } finally { await db.end() }
    const admin = new Client({...config,database:'sispace'})
    await admin.connect()
    try {
      const url = read('app.url').replace('%2Fvar%2Frun%2Fpostgresql',encodeURIComponent(socket))
      const ownerUrl = url.replace('sispace_app:'+read('app.key'),'sispace_owner:'+read('owner.key'))
      if (scenario !== 'container') {
        await pgTask('init',dir,socket)
        if (scenario !== 'upgrades' && scenario !== 'procedures') await checkEmployeeIsolation(url)
        await exerciseRestore(t,scenario,admin,url,ownerUrl,config,base)
        return
      }
      await admin.query('CREATE TABLE public.unrelated(v integer)')
      await assert.rejects(pgTask('init',dir,socket))
      assert.equal((await admin.query("SELECT FROM pg_roles WHERE rolname='sispace_app'")).rowCount,0)
      await admin.query('DROP TABLE public.unrelated')
      await pgTask('prepare',dir,socket)
      assert.equal((await admin.query("SELECT to_regnamespace('sispace') AS target")).rows[0].target,null)
      await pgTask('init',dir,socket)
      await assert.rejects(pgTask('init',dir,socket))
      for(const user of ['sispace_app','sispace_owner','postgres']) {
        const missing = new Client({host:socket,port:5432,database:'sispace',user,password:()=>''})
        try { await assert.rejects(missing.connect(),/SCRAM.*non-empty string/) }
        finally { await missing.end() }
      }
      const app = new Client({connectionString:url})
      await app.connect()
      try {
        await assert.rejects(app.query('CREATE SCHEMA unapproved'),{code:'42501'})
        await assert.rejects(app.query('SET ROLE sispace_owner'),{code:'42501'})
      } finally { await app.end() }
      await checkEmployeeIsolation(url)
      await exerciseRestore(t,scenario,admin,url,ownerUrl,config,base)
      rmSync(join(dir,'admin.key'))
      await admin.query('ALTER TABLE sispace.knowledge DROP COLUMN previous_graph')
      await assert.rejects(pgTask('check',dir,socket),{code:'42703'})
      await assert.rejects(pgTask('upgrade',dir,socket),{code:'42703'})
      await admin.query(stateV2+legacySchema+"COMMENT ON SCHEMA sispace IS 'SiSpace Next / PostgreSQL workspace / 3'")
      await assert.rejects(pgTask('check',dir,socket))
      await pgTask('upgrade',dir,socket)
      await pgTask('check',dir,socket)
      await admin.query('ALTER TABLE sispace.guides DROP COLUMN model_id')
      await assert.rejects(pgTask('check',dir,socket))
      await assert.rejects(pgTask('upgrade',dir,socket),{code:'42703'})
      // 已标记为新版的损坏库必须拒绝。只有模拟首版结构后才允许按旧版迁移补列。
      await admin.query(`${stateV2}${legacySchema} DROP TABLE sispace.knowledge_keys;
        ALTER TABLE sispace.knowledge DROP COLUMN previous_graph;
        COMMENT ON SCHEMA sispace IS 'SiSpace Next / PostgreSQL workspace / 1'`)
      await assert.rejects(pgTask('check',dir,socket))
      await pgTask('upgrade',dir,socket)
      await pgTask('upgrade',dir,socket)
      rmSync(join(dir,'owner.key'))
      await pgTask('check',dir,socket)
      chmodSync(join(dir,'app.key'),0o644)
      await assert.rejects(pgTask('check',dir,socket))
      chmodSync(join(dir,'app.key'),0o400)
      writeFileSync(hba,'local all all trust\n')
      await admin.query('SELECT pg_reload_conf()')
      await new Promise(resolve=>setTimeout(resolve,200))
      await assert.rejects(pgTask('check',dir,socket))
    } finally { await admin.end() }
  },()=>{
    try { ctl('-m','fast','stop') }
    finally {
      let checkpoint = 'log unavailable'
      try { checkpoint = shutdownCheckpoint(readFileSync(join(base,'postgres.log'),'utf8')) }
      catch { /* 旁读不可覆盖 pg_ctl 的结果。 */ }
      console.log('PG17 '+scenario+' shutdown checkpoint '+checkpoint)
    }
  },remove)
}
