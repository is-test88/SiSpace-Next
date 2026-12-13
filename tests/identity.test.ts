import { Client } from 'pg'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { setTimeout } from 'node:timers/promises'
import { PostgresState } from '../postgres/state.ts'
import { PgWorkspace } from './publication-fixture.ts'
import { createAnswer } from '../runtime/index.ts'
import { fixtureOwner, freshUrl } from './fresh.ts'
import { Directory } from '../identity/index.ts'

const north = { tenantId: 'north', userId: 'lin' }
const other = { tenantId: 'north', userId: 'zhou' }
const south = { tenantId: 'south', userId: 'lin' }

test('同名账号以组织区分，目录重启保留映射，新建目录不会认领旧数据', async t => {
  const url = freshUrl()
  const dir = new Directory(new PostgresState(url))
  t.after(() => dir.close())
  const [password] = await Promise.all([
    dir.provision(north, '北区'), dir.provision(south, '南区'), dir.provision(other, '同事'),
  ])
  assert.deepEqual(dir.people(north), [{ userId: 'zhou', name: '同事' }])
  await assert.rejects(dir.login('south', 'lin', password), { code: 'INVALID_LOGIN' })
  const token = await dir.login('north', 'lin', password)
  const subject = dir.subject(north)
  dir.close()
  const next = new Directory(new PostgresState(url))
  const fresh = new Directory(new PostgresState(freshUrl()))
  t.after(() => { next.close(); fresh.close() })
  assert.deepEqual(next.subject(north), subject)
  assert.deepEqual(next.session(token)?.actor, north)
  assert.notDeepEqual(next.subject(south), subject)
  assert.notDeepEqual(fresh.subject(north), subject)
  assert.equal(fresh.session(token), null)
})

test('轮换密码清除所有会话，停用阻止正在登录的尝试及账号再分配', async t => {
  const dir = new Directory(new PostgresState(freshUrl()))
  t.after(() => dir.close())
  const first = await dir.provision(north, '林同事')
  const signin = (p: string) => dir.login('north', 'lin', p)
  const [a, b] = await Promise.all([signin(first), signin(first)])
  assert.notEqual(a, b)
  assert.notEqual(dir.session(a)?.csrf, dir.session(b)?.csrf)
  const second = await dir.provision(north)
  assert.equal(dir.session(a), null)
  assert.equal(dir.session(b), null)
  await assert.rejects(signin(first), { code: 'INVALID_LOGIN' })
  const c = await signin(second)
  const inflight = signin(second)
  dir.disable(north)
  await assert.rejects(inflight, { code: 'INVALID_LOGIN' })
  assert.equal(dir.session(c), null)
  await assert.rejects(dir.provision(north, '新用户'), /不可覆盖/)
  await assert.rejects(dir.provision(north), /已停用/)
})

test('错误尝试限频，后台权限探测不延长空闲会话，持续使用仍受到期约束', async t => {
  let time = Date.now()
  const dir = new Directory(new PostgresState(freshUrl()), () => time)
  t.after(() => dir.close())
  const password = await dir.provision(north, '咨询员')
  const login = (p: string) => dir.login('north', 'lin', p)
  for (let n = 0; n < 5; n++) await assert.rejects(login('invalid'), { code: 'INVALID_LOGIN' })
  await assert.rejects(login(password), { code: 'TRY_LATER' })
  time += 60_001
  const a = await login(password)
  const b = await login(password)
  for (let i = 1; i <= 48; i++) {
    time += 10 * 60_000
    assert.equal(!!dir.session(a), i < 3)
    assert.equal(!!dir.session(b, true), i < 48)
  }
})

test('目录缺少组织命名空间或格式错误时拒绝启动，不自动分配新身份', async () => {
  const url = freshUrl()
  const owner = await fixtureOwner(url)
  try {
    for (const sql of ["UPDATE realm SET namespace='invalid'",'DELETE FROM realm']) {
      await owner.query(sql)
      assert.throws(() => new PostgresState(url), /迁移/)
    }
    assert.equal((await owner.query('SELECT FROM realm')).rowCount,0)
  } finally { await owner.end() }
})

test('停用账号和清除会话原子提交，事务中途失败或误用时保留原授权', t => {
  const db = new PostgresState(freshUrl())
  t.after(() => db.close())
  const dir = new Directory(db)
  const issuer = 'https://login.invalid'
  dir.provisionFederated(north, '北区', issuer, 'member')
  const secret = dir.loginFederated(issuer, 'member')
  const active = () => !!dir.session(secret)
  assert.throws(() => db.write(async () => dir.disable(north)), /不允许异步/)
  assert.throws(() => db.read(() => dir.disable(north)), /状态操作失败/)
  assert.throws(() => db.write(() => {
    dir.disable(north)
    assert.equal(active(), false)
    db.write(() => {})
  }), /事务已打开/)
  assert.equal(active(), true)
  // 即使调用方捕获了 SQL 异常，PostgreSQL 也会把 COMMIT 转为 ROLLBACK，不能报告成功。
  assert.throws(() => db.write(() => {
    dir.disable(north)
    assert.throws(() => db.prepare('SELECT 1/0').get(), /状态操作失败/)
  }), /状态操作失败/)
  assert.equal(db.isTransaction, false)
  assert.equal(active(), true)
  db.write(() => dir.disable(north))
  assert.equal(active(), false)
})

function accounts(url: string, command: string, actor = north) {
  return new Promise<{ code: number | string | null; stdout: string; stderr: string }>(resolve => {
    execFile(process.execPath, ['identity/admin.ts', command, actor.tenantId, actor.userId],
      { env: { SISPACE_DATABASE_URL: url }, timeout: 10_000, encoding: 'utf8' },
      (error, stdout, stderr) => resolve({ code: error ? error.code ?? error.signal ?? null : 0, stdout, stderr }))
  })
}

test('本机账号停用预览仅输出所属组织的责任计数与待核提示，局部失败后仍可停用', async t => {
  const url = freshUrl()
  const owner = await fixtureOwner(url)
  const dir = new Directory(new PostgresState(url))
  const workspace = new PgWorkspace(url, createAnswer())
  t.after(async () => { dir.close(); await workspace.close(); await owner.end() })
  const nobody = { ...north, userId:'empty' }
  for (const actor of [north, south, other, nobody]) await dir.provision(actor, '同名保密账号')
  const mapped = dir.subject(north)
  const foreign = dir.subject(south)
  const colleague = dir.subject(other)
  const [employee, sameName, sameOrgName] = await Promise.all([mapped, foreign, colleague].map(actor => workspace.createEmployee(actor,
    {name:'同名保密员工',instructions:'保密指令'})))
  const sections = await workspace.importKnowledge(mapped, employee.id, '保密整文', ['保密正文第一段', '保密正文第二段'])
  assert.equal(sections.length, 2)
  await workspace.addKnowledge(foreign, sameName.id, {title:'外组织文档', content:'外组织正文'})
  await owner.query(`INSERT INTO workflow_versions(org,kind,version,spec,publisher,published)
    VALUES ('north','test',1,'{}','lin',0),('south','test',1,'{}','lin',0);
    INSERT INTO workflow_cases(id,org,kind,version,title,creator,reviewer,grantId,subject,draft,requestId,fingerprint,created,state)
    SELECT 'case-'||id, org, 'test', 1, '保密流程','申请人','lin','old','保密主题','保密草稿',id,id,0,state
    FROM (VALUES ('1','north','pending'), ('2','north','working'), ('3','north','approved'),
      ('4','south','pending')) AS v(id,org,state);
    INSERT INTO schedules(id,tenantId,userId,requestId,employeeId,binding,name,prompt,repeat,time,date,nextAt,version)
    SELECT id, org, 'lin', id, 'employee','binding','保密排程','保密提问','daily','08:00','',next,1
    FROM (VALUES ('1','north',1), ('2','north',2), ('3','north',NULL), ('4','south',3)) AS v(id,org,next)`)
  await owner.query(`INSERT INTO plaza(id,tenant,owner,employeeId,name,note)
    VALUES ('north-plaza',$1,'lin',$3,'同名保密员工','保密简介'),
      ('south-plaza',$2,'lin',$4,'同名保密员工','保密简介'),
      ('colleague-plaza',$1,'zhou',$5,'同名保密员工','保密简介')`,
  [mapped.tenantId, foreign.tenantId, employee.id, sameName.id, sameOrgName.id])
  await owner.query(`INSERT INTO plaza_requests(id,listingId,applicant,state) VALUES
    ('access-1','north-plaza','保密申请人1','pending'),('access-2','north-plaza','保密申请人2','review'),
    ('access-3','south-plaza','保密申请人1','pending'),('access-4','colleague-plaza','保密申请人1','pending')`)
  await owner.query(`INSERT INTO consultations(id,tenant,creator,requestId,digest,createdAt,count)
    VALUES ('north-review',$1,'lin','1','x',0,2),('north-ready',$1,'lin','2','x',0,1),
      ('north-unverified',$1,'lin','3','x',0,1),('south-review',$2,'lin','1','x',0,1)`,
  [mapped.tenantId, foreign.tenantId])
  await owner.query(`INSERT INTO consultation_items(runId,position,employeeId,status,thread) VALUES
    ('north-review',0,'employee','review',NULL),('north-review',1,'employee','waiting',NULL),
    ('north-ready',0,'employee','ready','保密对话编号'),('north-unverified',0,'employee','ready',NULL),
    ('south-review',0,'employee','review',NULL)`)
  const versions = async () => (await owner.query(`SELECT 'account' AS area,tenantId||userId AS id,xmin::text AS version FROM accounts
    UNION ALL SELECT 'session',keyHash,xmin::text FROM sessions
    UNION ALL SELECT 'workflow',id,xmin::text FROM workflow_cases
    UNION ALL SELECT 'schedule',id,xmin::text FROM schedules
    UNION ALL SELECT 'access',id,xmin::text FROM plaza_requests
    UNION ALL SELECT 'consultation',runId||position,xmin::text FROM consultation_items ORDER BY 1,2`)).rows
  const before = await versions()
  const materialBefore = await workspace.knowledge(mapped, employee.id)
  const preview = (actor = north) => accounts(url, 'disable-preview', actor)
  const normal = await preview()
  assert.equal(normal.code, 0)
  assert.equal(normal.stderr, '')
  assert.match(normal.stdout, /north \/ lin（本机账号，已启用）/)
  assert.match(normal.stdout, /待复核流程  2 件.*改派复核人/)
  assert.match(normal.stdout, /已启用排程  2 条.*后续执行/)
  assert.match(normal.stdout, /待处理的广场访问申请  2 件.*核对/)
  assert.match(normal.stdout, /待确认结果的协作  2 次.*原记录/)
  assert.match(normal.stdout, /自有数字员工  待核.*接手资格/)
  assert.match(normal.stdout, /知识整份数与发布状态  待核.*当前发布版本/)
  assert.match(normal.stdout, /服务授权  待核.*撤权范围/)
  assert.doesNotMatch(normal.stdout, /保密|south|外组织|可以安全停用/)
  assert.ok(!normal.stdout.includes(mapped.tenantId))
  const another = await preview(south)
  assert.equal(another.code, 0)
  assert.match(another.stdout, /待处理的广场访问申请  1 件/)
  assert.match(another.stdout, /已启用排程  1 条/)
  const colleagueReport = await preview(other)
  assert.equal(colleagueReport.code, 0)
  assert.match(colleagueReport.stdout, /待处理的广场访问申请  1 件/)
  const empty = await preview(nobody)
  assert.equal(empty.code, 0)
  assert.equal(empty.stdout.match(/  0 [件条次]/g)?.length, 4)
  assert.equal(empty.stdout.match(/待核（缺少授权摘要）/g)?.length, 2)
  for (const denied of [await preview({...north, userId:'missing'}), await accounts(url, 'sso-disable-preview')]) {
    assert.deepEqual(denied, { code: 1, stdout: '', stderr: '无法确认有效账号。请核对组织、账号、账号类型及启用状态。\n' })
  }
  assert.deepEqual(await versions(), before)
  assert.deepEqual(await workspace.knowledge(mapped, employee.id), materialBefore)
  assert.deepEqual(await preview(), normal)

  const app = new URL(url).username
  assert.match(app, /^pgunit_[a-f0-9]+$/)
  await owner.query(`REVOKE SELECT ON schedules FROM ${app}`)
  const partial = await preview()
  assert.equal(partial.code, 1)
  assert.equal(partial.stderr, '')
  assert.match(partial.stdout, /已启用排程  待核（本项查询失败，可重试）/)
  assert.match(partial.stdout, /待确认结果的协作  2 次/)
  assert.deepEqual(await versions(), before)
  assert.deepEqual(await accounts(url, 'disable'), { code: 0, stdout: '账号已停用，登录会话已失效。\n', stderr: '' })
  assert.equal(dir.enabled(north), false)
  assert.equal(dir.enabled(south), true)
  const stopped = await preview()
  assert.equal(stopped.code, 1)
  assert.equal(stopped.stdout, '')
  await owner.query(`GRANT SELECT ON schedules TO ${app}`)
  assert.deepEqual(await preview(south), another)
})

test('本机账号管理 CLI 授予模型权限会更新版本，停用后账号不可用', async t => {
  const url = freshUrl()
  const dir = new Directory(new PostgresState(url))
  t.after(() => dir.close())
  await dir.provision(north, '合成账号')
  const version = dir.enabledVersion(north)!
  assert.equal((await accounts(url, 'models-grant')).code, 0)
  assert.equal(dir.modelAdmin(north), true)
  assert.equal(dir.enabledVersion(north), version + 1)
  assert.equal((await accounts(url, 'disable')).code, 0)
  assert.equal(dir.enabled(north), false)
})

test('本机账号停用预览在并发改版本或停用后丢弃已读详情', async t => {
  const url = freshUrl()
  const owner = await fixtureOwner(url)
  const dir = new Directory(new PostgresState(url))
  t.after(async () => { dir.close(); await owner.end() })
  await dir.provision(north, '合成账号')
  // 独立样本库中，预览读账号后会一直持有该锁，直到汇总快照结束。
  const previewReader = async () => (await owner.query<{ pid: number }>(`SELECT pid FROM pg_locks
    WHERE relation='accounts'::regclass AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
    AND mode='AccessShareLock' AND granted AND pid<>pg_backend_pid()`)).rows[0]?.pid
  const previewWaiting = async (pid: number) => !!(await owner.query(`SELECT FROM pg_locks WHERE relation='schedules'::regclass
    AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
    AND mode='AccessShareLock' AND NOT granted AND pid=$1`, [pid])).rowCount
  for (const command of ['models-grant', 'disable']) {
    await owner.query('BEGIN; LOCK TABLE schedules IN ACCESS EXCLUSIVE MODE')
    const reading = accounts(url, 'disable-preview')
    let exited: Awaited<typeof reading> | undefined
    void reading.then(result => { exited = result })
    function checkRunning(stage: string) {
      if (exited) assert.fail(`${command}：预览 CLI 在${stage}前提前退出，退出码或信号 ${exited.code}`)
    }
    try {
      // 启动仍受 accounts 的 10 秒限时约束。读到账号后才开始计排程锁观测次数。
      let pid = await previewReader()
      while (!pid) {
        checkRunning('读取账号')
        await setTimeout(10)
        pid = await previewReader()
      }
      let blocked = false
      for (let i = 0; i < 200 && !blocked; i++) {
        checkRunning('等待排程锁')
        blocked = await previewWaiting(pid)
        if (!blocked) await setTimeout(10)
      }
      assert.ok(blocked, '预览已验证账号并开始读取责任后，才修改账号')
      // 用已连接的目录提交，避免在排程锁等待期间启动另一个 CLI。
      if (command === 'models-grant') dir.setModelAdmin(north, true)
      else dir.disable(north)
      assert.ok(await previewWaiting(pid), '账号变更提交时预览仍应在等待排程锁')
    } finally {
      try { await owner.query('ROLLBACK') } finally { await reading }
    }
    assert.deepEqual(await reading, { code: 1, stdout: '',
      stderr: '账号或目录已变化，核查结果已丢弃。请确认当前状态后重新核查。\n' })
    if (command === 'models-grant') assert.equal((await accounts(url, 'disable-preview')).code, 0)
  }
})

test('E3 模型管理撤权再授使旧会话和发布授权失效，同名异组织不受影响', async t => {
  const url = freshUrl()
  const dir = new Directory(new PostgresState(url))
  const workspace = new PgWorkspace(url, createAnswer())
  t.after(async () => { await workspace.close(); dir.close() })
  const password = await dir.provision(north, '林')
  const remote = await dir.login('south', 'lin', await dir.provision(south, '林'))
  await dir.provision(other, '周')
  const owner = dir.subject(north)
  const { id } = await workspace.createEmployee(owner, { name: '助手', instructions: '内部说明' })
  const login = () => dir.login('north', 'lin', password)
  const before = await login()
  dir.setModelAdmin(north, true)
  assert.equal(dir.session(before), null)
  const token = await login()
  const version = dir.enabledVersion(north)!
  const authority = { organization: 'north', version, verify: () => {} }
  await workspace.library(owner, id, authority)
  dir.setModelAdmin(north, true)
  assert.equal(dir.enabledVersion(north), version)
  assert.deepEqual(dir.session(token)?.actor, north)
  dir.setModelAdmin(north, false)
  assert.equal(dir.modelAdmin(north), false)
  dir.setModelAdmin(north, true)
  assert.equal(dir.enabledVersion(north), version + 2)
  assert.equal(dir.session(token), null)
  assert.equal(dir.modelAdmin(north), true)
  assert.equal(dir.modelAdmin(south), false)
  assert.deepEqual(dir.session(remote)?.actor, south)
  await assert.rejects(workspace.library(owner, id, authority), { code: 'NOT_FOUND' })
  await workspace.library(owner, id, { ...authority, version: version + 2 })
  dir.setModelAdmin(other, true)
  await assert.rejects(workspace.library(dir.subject(other), id), { code: 'NOT_FOUND' })
  dir.disable(north)
  assert.equal(dir.modelAdmin(north), false)
  assert.deepEqual(dir.people(other), [])
  assert.throws(() => dir.setModelAdmin(north, true), /停用/)
  await assert.rejects(workspace.library(owner, id, { ...authority, version: version + 2 }), { code: 'NOT_FOUND' })
  assert.deepEqual(dir.session(remote)?.actor, south)
})

test('E3 应用角色不能改目录命名空间、覆写流程快照或创建状态对象', async t => {
  const db = new Client({ connectionString: freshUrl() })
  await db.connect()
  t.after(() => db.end())
  const { rows } = await db.query(`SELECT relname, relrowsecurity,
    has_table_privilege(c.oid,'SELECT') AS readable,
    has_table_privilege(c.oid,'INSERT') AS appendable,
    has_table_privilege(c.oid,'UPDATE') AS mutable,
    has_table_privilege(c.oid,'DELETE') AS removable,
    has_table_privilege(c.oid,'TRUNCATE,TRIGGER,REFERENCES') AS extra,
    pg_has_role(c.relowner,'MEMBER') AS owns
    FROM pg_class c WHERE relnamespace='sispace_state'::regnamespace AND relkind='r' ORDER BY relname`)
  const protectedTables = ['realm', 'schedule_calendars', 'workflow_forms']
  assert.deepEqual(rows.filter(r => protectedTables.includes(r.relname)).map(r => r.relname), protectedTables)
  for (const row of rows) {
    assert.equal(row.extra || row.owns, false, row.relname)
    if (protectedTables.includes(row.relname)) {
      assert.deepEqual([row.readable, row.appendable, row.mutable, row.removable],
        [true, row.relname !== 'realm', false, false], row.relname)
    }
  }
  t.diagnostic('状态表中无 RLS 且可读写删的表数 ' +
    rows.filter(r => !r.relrowsecurity && r.readable && r.appendable && r.mutable && r.removable).length)
  for (const sql of [
    'UPDATE sispace_state.realm SET namespace=namespace WHERE false',
    'DELETE FROM sispace_state.workflow_forms WHERE false',
    'DELETE FROM sispace_state.schedule_calendars WHERE false',
    'CREATE TABLE sispace_state.e3_probe(id integer)',
  ]) await assert.rejects(db.query(sql), { code: '42501' })
})
