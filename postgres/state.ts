import { isMainThread, MessageChannel, MessagePort, receiveMessageOnPort, Worker, workerData } from 'node:worker_threads'
import { isAsyncFunction } from 'node:util/types'
import { Client, types } from 'pg'

type Value = string | number | boolean | null
type Row = Record<string, Value>
type Result = { rows: Row[]; changes: number }

export const workspaceLabel = 'SiSpace Next / PostgreSQL workspace / 6'
export const stateLabel = 'SiSpace Next / PostgreSQL state / 9'

export const outboxProbe = `SELECT bool_and((
  c.relkind='r' AND c.relpersistence='p' AND NOT c.relrowsecurity AND NOT c.relhasrules
  AND c.relowner=(SELECT nspowner FROM pg_namespace WHERE nspname='sispace_state')
  AND NOT EXISTS (SELECT FROM aclexplode(c.relacl) WHERE grantee=0)
  AND NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid=t AND NOT tgisinternal)
  AND (SELECT string_agg(attname,' ' ORDER BY attnum)=cols AND bool_and(attnotnull AND NOT atthasdef
    AND atttypid='text'::regtype AND attcollation='pg_catalog."C"'::regcollation AND attacl IS NULL)
    FROM pg_attribute WHERE attrelid=t AND attnum>0 AND NOT attisdropped)
  AND (SELECT count(*)=2 AND bool_and(convalidated AND NOT condeferrable AND
    ((contype='p' AND array_to_string(conkey,' ')=pk) OR
     (contype::text=kind AND array_to_string(conkey,' ')=keys AND confrelid=parent
      AND (kind='u' OR (array_to_string(confkey,' ')=refs AND confdeltype='a' AND confupdtype='a')))))
    FROM pg_constraint WHERE conrelid=t)
  AND (SELECT count(*)=CASE WHEN kind='u' THEN 2 ELSE 1 END AND bool_and(indisvalid AND indisready)
    FROM pg_index WHERE indrelid=t AND (indisunique OR indisexclusion))
  ) IS TRUE) AND count(*)=4 AS ready
  FROM (VALUES
    ('sispace_state.synthetic_actions'::regclass,'tenant aid business_key principal snapshot first_ref','1 2','u','1 3',
      0::oid,''),
    ('sispace_state.synthetic_applications'::regclass,'tenant ref aid revision','1 2','f','1 3',
      'sispace_state.synthetic_actions'::regclass,'1 2'),
    ('sispace_state.synthetic_requests'::regclass,'tenant principal command ref','1 2 3','f','1 4',
      'sispace_state.synthetic_applications'::regclass,'1 2'),
    ('sispace_state.synthetic_events'::regclass,'tenant aid snapshot_version','1 2','f','1 2',
      'sispace_state.synthetic_actions'::regclass,'1 2')
  ) v(t,cols,pk,kind,keys,parent,refs) JOIN pg_class c ON c.oid=t`

export async function checkOutbox(db: Pick<Client,'query'>, role: string) {
  if (!(await db.query(outboxProbe)).rows[0].ready) throw Error('合成登记结构异常，请核对迁移。')
  const result = await db.query(`SELECT bool_and(has_table_privilege($1,t,'SELECT') AND has_table_privilege($1,t,'INSERT')
    AND NOT has_table_privilege($1,t,'DELETE,TRUNCATE,TRIGGER,MAINTAIN,INSERT WITH GRANT OPTION,SELECT WITH GRANT OPTION')
    AND NOT has_any_column_privilege($1,t,'UPDATE,REFERENCES')) AS ready
    FROM unnest(ARRAY['sispace_state.synthetic_actions','sispace_state.synthetic_applications',
      'sispace_state.synthetic_requests','sispace_state.synthetic_events']) v(t)`,[role])
  if (!result.rows[0].ready) throw Error('合成登记权限异常，请核对迁移。')
}

export const proposalProbe = `SELECT
  EXISTS (SELECT FROM pg_class WHERE oid='sispace_state.proposal_requests'::regclass
    AND relkind='r' AND relpersistence='p' AND NOT relrowsecurity AND NOT relhasrules
    AND NOT EXISTS (SELECT FROM aclexplode(relacl) WHERE grantee=0)
    AND NOT EXISTS (SELECT FROM pg_index WHERE indrelid='sispace_state.proposal_requests'::regclass
      AND (indisexclusion OR (indisunique AND NOT indisprimary)))
    AND relowner=(SELECT nspowner FROM pg_namespace WHERE nspname='sispace_state'))
  AND (SELECT count(*)=5 AND bool_and(attnotnull AND NOT atthasdef AND (
    (attname IN ('tenant','actor','digest') AND atttypid='text'::regtype AND attcollation='pg_catalog."C"'::regcollation)
    OR (attname='request_id' AND atttypid='uuid'::regtype)
    OR (attname='created' AND atttypid='timestamptz'::regtype)))
    FROM pg_attribute WHERE attrelid='sispace_state.proposal_requests'::regclass AND attnum>0 AND NOT attisdropped)
  AND (SELECT count(*) FROM pg_constraint WHERE conrelid='sispace_state.proposal_requests'::regclass
    AND convalidated AND NOT condeferrable AND (
      (contype='p' AND pg_get_constraintdef(oid)='PRIMARY KEY (tenant, actor, request_id)')
      OR (contype='c' AND pg_get_expr(conbin,conrelid)='(digest ~ ''^[0-9a-f]{64}$''::text)')))=2 AS ready`

export async function checkProposals(db: Pick<Client,'query'>, role: string) {
  if (!(await db.query(proposalProbe)).rows[0].ready) throw Error('候选请求结构异常，请核对迁移。')
  const result = await db.query(`SELECT has_table_privilege($1,t,'INSERT')
    AND NOT has_table_privilege($1,t,'DELETE,TRUNCATE,TRIGGER,MAINTAIN,INSERT WITH GRANT OPTION')
    AND NOT has_any_column_privilege($1,t,'SELECT,UPDATE,REFERENCES,INSERT WITH GRANT OPTION') AS ready
    FROM (VALUES ('sispace_state.proposal_requests')) v(t)`,[role])
  if (!result.rows[0].ready) throw Error('候选请求权限异常，请核对迁移。')
}

export const privateRoomProbe = `SELECT
  (SELECT count(*) FROM pg_attribute WHERE NOT attisdropped AND
    ((attrelid='sispace_state.private_rooms'::regclass AND attname IN ('room','principal','version','employee','revision','thread'))
    OR (attrelid='sispace_state.private_handoffs'::regclass AND attname IN ('id','room','principal','version','action','operator','digest','created'))
    OR (attrelid='sispace_state.private_events'::regclass AND attname IN ('id','room','principal','version','action','employee','digest','created'))
    OR (attrelid='sispace_state.private_dispatches'::regclass AND attname IN ('id','room')))
    AND attnotnull=(attname NOT IN ('employee','thread'))
    AND atttypid=CASE attname WHEN 'version' THEN 'integer'::regtype WHEN 'created' THEN 'bigint'::regtype ELSE 'text'::regtype END)=24
  AND (SELECT count(*) FROM pg_constraint WHERE convalidated AND NOT condeferrable AND (
    (conrelid='sispace_state.private_rooms'::regclass AND pg_get_constraintdef(oid)='PRIMARY KEY (room)')
    OR (conrelid='sispace_state.private_handoffs'::regclass AND pg_get_constraintdef(oid)='UNIQUE (room, version)')
    OR (conrelid IN ('sispace_state.private_handoffs'::regclass,'sispace_state.private_events'::regclass,'sispace_state.private_dispatches'::regclass)
      AND (pg_get_constraintdef(oid)='PRIMARY KEY (id)' OR (contype='f' AND conkey='{2}'
        AND confrelid='sispace_state.private_rooms'::regclass AND confkey='{1}' AND confdeltype='a')))
    OR (conrelid='sispace_state.private_dispatches'::regclass AND (pg_get_constraintdef(oid)='UNIQUE (room)'
      OR (contype='f' AND conkey='{1}' AND confrelid='sispace_state.inbox'::regclass AND confkey='{1}' AND confdeltype='a')))
  ))=10 AS ready`

export async function checkPrivateRooms(db: Pick<Client,'query'>, role: string) {
  if (!(await db.query(privateRoomProbe)).rows[0].ready) throw Error('私聊选择结构异常，请核对迁移。')
  const result = await db.query(`SELECT bool_and(has_table_privilege($1,t,'SELECT')
    AND has_table_privilege($1,t,'INSERT') AND NOT has_table_privilege($1,t,'TRUNCATE,TRIGGER,REFERENCES')
    AND has_table_privilege($1,t,'DELETE')=(t='sispace_state.private_dispatches')
    AND CASE WHEN t='sispace_state.private_rooms' THEN has_table_privilege($1,t,'UPDATE')
      ELSE NOT has_any_column_privilege($1,t,'UPDATE') END) AS ready
    FROM unnest(ARRAY['sispace_state.private_handoffs','sispace_state.private_rooms','sispace_state.private_events','sispace_state.private_dispatches']) t`,[role])
  if (!result.rows[0].ready) throw Error('私聊选择权限异常，请核对迁移。')
}

export const teamProbe = `SELECT
  (SELECT count(*) FROM pg_attribute WHERE attnotnull AND NOT attisdropped AND
    ((attrelid='sispace_state.teams'::regclass AND attname IN ('tenant','creator','id','version','name','config'))
    OR (attrelid='sispace_state.team_operations'::regclass AND attname IN ('tenant','creator','id','requestid','digest','version'))
    OR (attrelid='sispace_state.team_runs'::regclass AND attname IN ('tenant','creator','id','runid','version','slots','preview')))
    AND atttypid=CASE WHEN attname='version' THEN 'integer'::regtype ELSE 'text'::regtype END)=19
  AND (SELECT count(*) FROM pg_constraint WHERE convalidated AND NOT condeferrable AND (
    (conrelid='sispace_state.teams'::regclass AND contype='p' AND conkey='{1,2,3}')
    OR (conrelid='sispace_state.team_operations'::regclass AND contype='p' AND conkey='{1,2,4}')
    OR (conrelid='sispace_state.team_runs'::regclass AND ((contype='p' AND conkey='{4}') OR (contype='u' AND conkey='{7}')
      OR (contype='f' AND conkey='{4}' AND confrelid='sispace_state.consultations'::regclass AND confkey='{1}' AND confdeltype='a')))
    OR (conrelid IN ('sispace_state.team_operations'::regclass,'sispace_state.team_runs'::regclass)
      AND contype='f' AND conkey='{1,2,3}' AND confrelid='sispace_state.teams'::regclass AND confkey='{1,2,3}' AND confdeltype='a')
  ))=7 AS ready`

export async function checkTeams(db: Pick<Client, 'query'>, role: string) {
  if (!(await db.query(teamProbe)).rows[0].ready) throw Error('团队结构异常，请核对迁移。')
  const result = await db.query(`SELECT bool_and(has_table_privilege($1,t,'SELECT')
    AND has_table_privilege($1,t,'INSERT') AND NOT has_table_privilege($1,t,'DELETE,TRUNCATE,TRIGGER,REFERENCES')
    AND CASE WHEN t='sispace_state.teams' THEN has_table_privilege($1,t,'UPDATE')
      ELSE NOT has_any_column_privilege($1,t,'UPDATE') END) AS ready
    FROM unnest(ARRAY['sispace_state.teams','sispace_state.team_operations','sispace_state.team_runs']) t`,[role])
  if (!result.rows[0].ready) throw Error('团队权限异常，请核对迁移。')
}

export const collaborationProbe = `SELECT EXISTS (
    SELECT FROM pg_attribute a JOIN pg_constraint c ON c.conrelid=a.attrelid AND c.conkey=ARRAY[a.attnum]
    WHERE a.attrelid='sispace_state.consultation_items'::regclass AND a.attname='binding'
      AND a.atttypid='text'::regtype AND a.attcollation='pg_catalog."C"'::regcollation
      AND NOT a.attisdropped AND NOT a.attnotnull AND NOT a.atthasdef
      AND c.contype='c' AND c.convalidated
      AND pg_get_expr(c.conbin,c.conrelid)='((binding IS NULL) OR (binding ~ ''^[0-9a-f]{64}$''::text))'
  ) AS ready`

export async function checkCollaboration(db: Pick<Client, 'query'>) {
  if (!(await db.query(collaborationProbe)).rows[0].ready) throw Error('协作分项绑定结构异常，请核对迁移。')
}

// 启动和升级共用结构核验。按列名验证键序，避免依赖迁移时生成的约束名称。
export const procedureProbe = `SELECT
  (SELECT count(*) FROM pg_attribute WHERE attrelid='sispace_state.workflow_procedures'::regclass
    AND attnotnull AND NOT attisdropped AND ((attname IN ('org','id','title','spec','member') AND atttypid='text'::regtype)
      OR (attname='revision' AND atttypid='integer'::regtype) OR (attname='updated' AND atttypid='bigint'::regtype)))=7
  AND (SELECT count(*) FROM pg_attribute WHERE attrelid='sispace_state.workflow_procedure_receipts'::regclass
    AND attnotnull AND NOT attisdropped AND ((attname IN ('org','member','requestid','digest','id') AND atttypid='text'::regtype)
      OR (attname='revision' AND atttypid='integer'::regtype)))=6
  AND (SELECT count(*) FROM pg_constraint c WHERE convalidated AND NOT condeferrable AND (
    (conrelid='sispace_state.workflow_procedures'::regclass AND contype='p' AND pg_get_constraintdef(oid)='PRIMARY KEY (org, id)')
    OR (conrelid='sispace_state.workflow_procedure_receipts'::regclass AND contype='p'
      AND pg_get_constraintdef(oid)='PRIMARY KEY (org, member, requestid)')
    OR (conrelid='sispace_state.workflow_procedure_receipts'::regclass AND contype='f'
      AND confrelid='sispace_state.workflow_procedures'::regclass AND confdeltype='a' AND confupdtype='a'
      AND ARRAY(SELECT attname::text FROM unnest(conkey) WITH ORDINALITY k(num,pos)
        JOIN pg_attribute ON attrelid=c.conrelid AND attnum=k.num ORDER BY pos)=ARRAY['org','id']
      AND ARRAY(SELECT attname::text FROM unnest(confkey) WITH ORDINALITY k(num,pos)
        JOIN pg_attribute ON attrelid=c.confrelid AND attnum=k.num ORDER BY pos)=ARRAY['org','id'])))=3 AS ready`

export async function checkProcedures(db:Client, role:string) {
  if (!(await db.query(procedureProbe)).rows[0].ready) throw Error('流程草稿或回执结构异常，请核对迁移。')
  const result=await db.query(`SELECT
    has_table_privilege($1,'sispace_state.workflow_procedures','SELECT') AND
    has_table_privilege($1,'sispace_state.workflow_procedures','INSERT') AND
    has_table_privilege($1,'sispace_state.workflow_procedures','UPDATE') AND
    NOT has_table_privilege($1,'sispace_state.workflow_procedures','DELETE,TRUNCATE,TRIGGER,REFERENCES') AND
    has_table_privilege($1,'sispace_state.workflow_procedure_receipts','SELECT') AND
    has_table_privilege($1,'sispace_state.workflow_procedure_receipts','INSERT') AND
    NOT has_table_privilege($1,'sispace_state.workflow_procedure_receipts','UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES') AND
    NOT has_any_column_privilege($1,'sispace_state.workflow_procedure_receipts','UPDATE') AS ready`,[role])
  if (!result.rows[0].ready) throw Error('流程草稿或回执权限异常，请核对迁移。')
}

const camelCase = `tenantId userId identityKey keyHash lastSeen grantId caseId requestId employeeId nextAt chatId
  listingId createdAt runId inputTokens outputTokens estimatedCny ownerId operatorId confirmedAt requestedAt
  claimedAt finishedAt`.split(/\s+/)
const names = new Map(camelCase.map(name => [name.toLowerCase(), name]))
// 状态写入也在锁后读取，避免沿用等待锁之前的身份或任务状态。
const beginWrite = 'BEGIN ISOLATION LEVEL READ COMMITTED'
const lock = 'SELECT pg_advisory_xact_lock(1936286561, 1)'
type Operation = 'check' | 'query' | 'read' | 'write' | 'commit' | 'rollback'
type Job = { operation: Operation; sql: string; params: Value[]; wake: Int32Array }
type WorkerOptions = { configuration: string; reply: MessagePort }

// The state API performs short synchronous checks between business operations.
// Keep the protocol and connection in a dedicated worker, with a hard wait limit in its caller.
export class PostgresState {
  #port: MessagePort
  #worker: Worker
  #closed = false
  #transaction = false

  constructor(configuration: string) {
    if (!configuration?.trim()) throw Error('缺少 PostgreSQL 状态连接配置。')
    const {port1, port2} = new MessageChannel()
    this.#port = port1
    this.#worker = new Worker(new URL('./state.ts', import.meta.url), {
      workerData: {configuration, reply: port2}, transferList: [port2], execArgv: [],
    })
    this.#worker.on('error', () => this.close())
    this.#worker.on('exit', () => this.close())
    try { this.#request('check') } catch (error) { this.close(); throw error }
  }

  #request(operation: Operation, sql = '', params: Value[] = []): Result {
    if (this.#closed) throw Error('PostgreSQL 状态连接已关闭。')
    const wake = new Int32Array(new SharedArrayBuffer(4))
    this.#port.postMessage({operation, sql, params, wake} satisfies Job)
    if (Atomics.wait(wake, 0, 0, 6_000) === 'timed-out') {
      this.close()
      throw Error('PostgreSQL 状态操作超时，请核对连接和原请求。')
    }
    const result = receiveMessageOnPort(this.#port)?.message as Result | undefined
    if (!result) throw Error('PostgreSQL 状态操作失败，请核对配置和迁移。')
    return result
  }

  prepare(query: string) {
    return {
      get: (...params: Value[]): Row | undefined => this.#request('query', query, params).rows[0],
      all: (...params: Value[]) => this.#request('query', query, params).rows,
      run: (...params: Value[]) => ({changes: this.#request('query', query, params).changes}),
    }
  }

  get isTransaction() { return this.#transaction }

  read<T>(run: () => T): T { return this.#run('read', run) }
  write<T>(run: () => T): T { return this.#run('write', run) }

  // 只允许短同步操作。先结束事务并释放锁，再执行模型调用或外部适配器。
  #run<T>(mode: 'read' | 'write', run: () => T): T {
    if (this.#transaction) throw Error('状态事务已打开。')
    if (isAsyncFunction(run)) throw Error('状态事务不允许异步操作。')
    this.#request(mode)
    this.#transaction = true
    try {
      const result = run()
      if (result instanceof Promise) throw Error('状态事务不允许异步操作。')
      this.#request('commit')
      return result
    } catch (error) {
      try { this.#request('rollback') } catch { this.close() }
      throw error
    } finally {
      this.#transaction = false
    }
  }

  close() {
    if (this.#closed) return
    this.#closed = true
    this.#port.close()
    void this.#worker.terminate()
  }
}

function worker({configuration, reply}: WorkerOptions) {
  types.setTypeParser(20, value => {
    const number = Number(value)
    if (!Number.isSafeInteger(number)) throw Error('整数超出支持范围')
    return number
  })
  types.setTypeParser(1700, Number)
  const client = new Client({connectionString: configuration, connectionTimeoutMillis: 4_000,
    statement_timeout: 2_000, lock_timeout: 1_500, idle_in_transaction_session_timeout: 5_000})
  client.on('error', () => reply.close())
  let inTransaction = false
  async function execute({operation,sql,params}: Job) {
    if (operation === 'check') {
      await client.connect()
      const role = await client.query(`SELECT r.rolname FROM pg_catalog.pg_roles r, pg_catalog.pg_namespace n
        WHERE n.nspname='sispace_state' AND pg_catalog.obj_description(n.oid,'pg_namespace')=$1
          AND EXISTS (SELECT FROM pg_catalog.pg_namespace w WHERE w.nspname='sispace' AND w.nspowner=n.nspowner
            AND pg_catalog.obj_description(w.oid,'pg_namespace')=$2)
          AND r.rolname=current_user AND current_user=session_user
          AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication)
          AND NOT pg_catalog.pg_has_role(r.oid,n.nspowner,'MEMBER')`, [stateLabel,workspaceLabel])
      if (role.rowCount !== 1) throw Error('状态 schema 未迁移或应用角色权限不符')
      await client.query('SET search_path=sispace_state,pg_catalog,pg_temp')
      await checkCollaboration(client)
      await checkProposals(client,role.rows[0].rolname)
      await checkOutbox(client,role.rows[0].rolname)
      await checkPrivateRooms(client,role.rows[0].rolname)
      await checkTeams(client,role.rows[0].rolname)
      await checkProcedures(client,role.rows[0].rolname)
      // 启动时校验新列与只读、追加权限。缺失迁移不能等到第一张申请或排程才报错。
      const checks = await client.query(`SELECT
        EXISTS (SELECT FROM realm WHERE id=1 AND namespace COLLATE "C" ~ '^[a-f0-9]{64}$') AND
        has_table_privilege('workflow_forms','INSERT') AND
        has_table_privilege('schedule_calendars','INSERT') AS ready`)
      if (!checks.rows[0].ready) throw Error('请核对组织命名空间、复核表和工作日历表授权。')
      await client.query(`SELECT f.caseId,f.previous,f.reason,f.payload,c.task,c.snapshot
        FROM workflow_forms f, schedule_calendars c LIMIT 0`)
      return {rows: [], changes: 0}
    }
    if (operation === 'read' || operation === 'write') {
      if (inTransaction) throw Error('状态事务已打开')
      await client.query(operation === 'read' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : beginWrite)
      try { if (operation === 'write') await client.query(lock) }
      catch (error) { await client.query('ROLLBACK'); throw error }
      inTransaction = true
      return {rows: [], changes: 0}
    }
    if (operation === 'commit' || operation === 'rollback') {
      const result = await client.query(operation === 'commit' ? 'COMMIT' : 'ROLLBACK')
      inTransaction = false
      if (operation === 'commit' && result.command !== 'COMMIT') throw Error('状态事务未提交。')
      return {rows: [], changes: 0}
    }
    const separate = !inTransaction && /^(INSERT|UPDATE|DELETE)\b/i.test(sql.trim())
    if (separate) await client.query(beginWrite)
    try {
      if (separate) await client.query(lock)
      const result = await client.query(sql, params)
      if (separate) await client.query('COMMIT')
      return {rows: result.rows.map(row => Object.fromEntries(Object.entries(row as Row).map(([key, value]) =>
        [names.get(key) ?? key, value]))), changes: result.rowCount ?? 0}
    } catch (error) {
      if (separate) await client.query('ROLLBACK')
      throw error
    }
  }
  reply.on('message', async (job: Job) => {
    const { wake } = job
    try { reply.postMessage(await execute(job)) }
    catch { reply.postMessage(null) }
    finally { Atomics.store(wake, 0, 1); Atomics.notify(wake, 0) }
  })
  reply.on('close', () => { void client.end() })
}

if (!isMainThread && workerData?.reply instanceof MessagePort) worker(workerData)
