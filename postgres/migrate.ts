import { readFile } from 'node:fs/promises'
import { Client } from 'pg'
import { workspaceLabel, workspaceProbe } from './database.ts'
import { checkOutbox, checkProposals, checkPrivateRooms, checkTeams, checkCollaboration, checkProcedures, stateLabel } from './state.ts'
import { indexBatch } from './graph.ts'

// 新库与升级共用同一组约束。已有会话的 API 来源不可推断，保留 NULL。
const upgrades = `
  ALTER TABLE sispace.guides ADD COLUMN IF NOT EXISTS model_id text
    CHECK (model_id COLLATE "C" ~ '^[a-z][a-z0-9_-]{0,47}$');
  ALTER TABLE sispace.chats ADD COLUMN IF NOT EXISTS model_binding text
    CHECK (model_binding COLLATE "C" ~ '^[0-9a-f]{64}$');
  ALTER TABLE sispace.employees
    ADD COLUMN IF NOT EXISTS welcome text NOT NULL DEFAULT '' CHECK(length(welcome)<=500),
    ADD COLUMN IF NOT EXISTS starters text[] NOT NULL DEFAULT '{}'
      CHECK(cardinality(starters)<=4 AND array_position(starters,NULL) IS NULL);
  ALTER TABLE sispace.knowledge
    ADD COLUMN IF NOT EXISTS graph jsonb CHECK (graph IS NULL OR
      (jsonb_typeof(graph)='object' AND graph->>'version'='1' AND jsonb_typeof(graph->'facts')='array'
        AND jsonb_array_length(graph->'facts') BETWEEN 1 AND 24) IS TRUE),
    ADD COLUMN IF NOT EXISTS graph_revision boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS edition integer NOT NULL DEFAULT 1 CHECK (edition>0),
    ADD COLUMN IF NOT EXISTS revised_at text,
    ADD COLUMN IF NOT EXISTS supersedes text,
    ADD COLUMN IF NOT EXISTS document_id text,
    ADD COLUMN IF NOT EXISTS import_hash text CHECK(import_hash COLLATE "C" ~ '^[0-9a-f]{64}$');
  CREATE UNIQUE INDEX IF NOT EXISTS knowledge_previous ON sispace.knowledge(tenant,employee,supersedes)
    WHERE supersedes IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS knowledge_import ON sispace.knowledge(tenant,employee,import_hash)
    WHERE import_hash IS NOT NULL;
  CREATE INDEX IF NOT EXISTS knowledge_document ON sispace.knowledge(tenant,employee,document_id)
    WHERE document_id IS NOT NULL;`

const unindexedWorkspace = 'SiSpace Next / PostgreSQL workspace / 1'
const indexedWorkspace = 'SiSpace Next / PostgreSQL workspace / 2'
const scopedWorkspace = 'SiSpace Next / PostgreSQL workspace / 3'
const annotatedWorkspace = 'SiSpace Next / PostgreSQL workspace / 4'
const markWorkspace = `COMMENT ON SCHEMA sispace IS '${workspaceLabel}'`

// /4 仅保留同一份正文的上一次标注。旧库没有这份快照，不从现行图谱推测。
const addPreviousGraph = `ALTER TABLE sispace.knowledge ADD COLUMN previous_graph jsonb
  CHECK (previous_graph IS NULL OR (jsonb_typeof(previous_graph)='object'
    AND previous_graph->'version'='1'::jsonb AND jsonb_typeof(previous_graph->'facts')='array'
    AND jsonb_array_length(previous_graph->'facts') BETWEEN 1 AND 24) IS TRUE)`

// 派生索引与原文共用数据库和事务。只有原迁移角色可创建或回填，不能由应用启动触发。
async function createGraphIndex(db: Client, appRole: string, backfill: boolean) {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(appRole)) throw Error('无法确定原应用角色')
  await db.query(`SET LOCAL search_path=pg_catalog,sispace,pg_temp;
    CREATE TABLE sispace.knowledge_keys(
      tenant text NOT NULL, employee text NOT NULL, source text NOT NULL,
      token text COLLATE "C" NOT NULL CHECK (token ~ '^[mn][0-9a-f]{64}$'),
      PRIMARY KEY(tenant,employee,token,source),
      FOREIGN KEY(tenant,source) REFERENCES sispace.knowledge(tenant,id) ON DELETE CASCADE
    );
    CREATE INDEX knowledge_keys_source ON sispace.knowledge_keys(tenant,source);
    REVOKE ALL ON sispace.knowledge_keys FROM PUBLIC, "${appRole}"`)
  if (backfill) {
    // 仅在未提交的 DDL 事务中让当前迁移角色读取图谱。保留原表的 FORCE RLS，
    // 不读正文，不授予应用跨组织访问。失败或断开时整次迁移回滚。
    await db.query(`CREATE POLICY graph_migration ON sispace.knowledge FOR SELECT TO CURRENT_USER USING (true);
      DECLARE annotations NO SCROLL CURSOR FOR
        SELECT tenant,employee,id,graph FROM sispace.knowledge WHERE graph IS NOT NULL`)
    while (true) {
      const {rows} = await db.query('FETCH FORWARD 128 FROM annotations')
      if (!rows.length) break
      await indexBatch(db,rows)
    }
    await db.query('CLOSE annotations; DROP POLICY graph_migration ON sispace.knowledge')
  }
  await db.query(`
    CREATE POLICY graph_owner ON sispace.knowledge_keys FOR INSERT WITH CHECK (
      tenant=org() AND current_setting('sispace.scope',true)='write' AND EXISTS (
        SELECT FROM knowledge k WHERE k.tenant=knowledge_keys.tenant AND k.employee=knowledge_keys.employee
          AND k.id=knowledge_keys.source AND k.owner_id=actor() AND k.graph IS NOT NULL));
    CREATE POLICY graph_lookup ON sispace.knowledge_keys FOR SELECT USING (
      tenant=org() AND current_setting('sispace.scope',true)='turn' AND binding(employee) IS NOT NULL);
    ALTER TABLE sispace.knowledge_keys ENABLE ROW LEVEL SECURITY;
    ALTER TABLE sispace.knowledge_keys FORCE ROW LEVEL SECURITY;
    GRANT SELECT,INSERT ON sispace.knowledge_keys TO "${appRole}";
    ${backfill ? 'ALTER' : 'CREATE'} POLICY private_answers ON sispace.answers USING (
      tenant=org() AND uid=actor() AND EXISTS (SELECT FROM chats c WHERE c.id=answers.chat AND
        dependencies <@ ARRAY(SELECT k.id FROM knowledge k WHERE k.tenant=answers.tenant
          AND k.employee=c.employee AND k.id=ANY(answers.dependencies))))`)
}

const operationsState = 'SiSpace Next / PostgreSQL state / 2'
const proposalState = 'SiSpace Next / PostgreSQL state / 8'
const handoffState = 'SiSpace Next / PostgreSQL state / 7'
const selectionState = 'SiSpace Next / PostgreSQL state / 6'
const teamState = 'SiSpace Next / PostgreSQL state / 5'
const bindingState = 'SiSpace Next / PostgreSQL state / 4'
const procedureState = 'SiSpace Next / PostgreSQL state / 3'
const addBinding = `ALTER TABLE sispace_state.consultation_items ADD COLUMN binding text COLLATE "C"
  CHECK (binding IS NULL OR binding ~ '^[0-9a-f]{64}$')`
const markState = `COMMENT ON SCHEMA sispace_state IS '${stateLabel}'`
const previousState = 'SiSpace Next / PostgreSQL state / 1'

// 旧版统一库和新库使用同一套 DDL。表单、关联和日历不可修改。
// 原单只允许一个后继，日历随任务级联清理。应用角色无需直接删除这些表的权限。
async function migrateOperations(db: Client, appRole: string) {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(appRole)) throw Error('无法确定原应用角色')
  await db.query(`
    CREATE TABLE sispace_state.workflow_forms(
      caseId text PRIMARY KEY REFERENCES sispace_state.workflow_cases(id),
      previous text UNIQUE REFERENCES sispace_state.workflow_cases(id),
      reason text, payload text CHECK (payload IS JSON OBJECT),
      CHECK ((previous IS NULL AND reason IS NULL) OR
        (previous IS NOT NULL AND previous<>caseId AND reason IS NOT NULL AND reason IN ('reassign','revise')))
    );
    CREATE TABLE sispace_state.schedule_calendars(
      task text PRIMARY KEY REFERENCES sispace_state.schedules(id) ON DELETE CASCADE,
      snapshot text NOT NULL CHECK (snapshot IS JSON OBJECT)
    );
    REVOKE ALL ON sispace_state.workflow_forms, sispace_state.schedule_calendars FROM PUBLIC, "${appRole}";
    GRANT SELECT, INSERT ON sispace_state.workflow_forms, sispace_state.schedule_calendars TO "${appRole}";
    COMMENT ON SCHEMA sispace_state IS '${operationsState}'`)
}

async function migrateProcedures(db:Client, role:string) {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(role)) throw Error('无法确定原应用角色')
  await db.query(`
    CREATE TABLE sispace_state.workflow_procedures(
      org text NOT NULL, id text NOT NULL, revision integer NOT NULL CHECK (revision>0),
      title text NOT NULL, spec text NOT NULL CHECK (spec IS JSON OBJECT WITH UNIQUE KEYS),
      member text NOT NULL, updated bigint NOT NULL, PRIMARY KEY(org,id)
    );
    CREATE TABLE sispace_state.workflow_procedure_receipts(
      org text NOT NULL, member text NOT NULL, requestId text NOT NULL,
      digest text NOT NULL CHECK (digest COLLATE "C" ~ '^[a-f0-9]{64}$'),
      id text NOT NULL, revision integer NOT NULL CHECK (revision>0),
      PRIMARY KEY(org,member,requestId), FOREIGN KEY(org,id) REFERENCES sispace_state.workflow_procedures(org,id)
    );
    REVOKE ALL ON sispace_state.workflow_procedures,sispace_state.workflow_procedure_receipts FROM PUBLIC,"${role}";
    GRANT SELECT,INSERT ON sispace_state.workflow_procedures,sispace_state.workflow_procedure_receipts TO "${role}";
    GRANT UPDATE ON sispace_state.workflow_procedures TO "${role}"`)
}

async function migrateTeams(db: Client, role: string) {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(role)) throw Error('无法确定原应用角色')
  await db.query(`
    CREATE TABLE sispace_state.teams(
      tenant text NOT NULL, creator text NOT NULL, id text NOT NULL, version integer NOT NULL CHECK(version>0),
      name text NOT NULL, config text NOT NULL CHECK(config IS JSON ARRAY WITH UNIQUE KEYS),
      PRIMARY KEY(tenant,creator,id)
    );
    CREATE TABLE sispace_state.team_operations(
      tenant text NOT NULL, creator text NOT NULL, id text NOT NULL, requestId text NOT NULL,
      digest text NOT NULL, version integer NOT NULL CHECK(version>0),
      PRIMARY KEY(tenant,creator,requestId), FOREIGN KEY(tenant,creator,id) REFERENCES sispace_state.teams
    );
    CREATE TABLE sispace_state.team_runs(
      tenant text NOT NULL, creator text NOT NULL, id text NOT NULL, runId text PRIMARY KEY REFERENCES sispace_state.consultations,
      version integer NOT NULL CHECK(version>0), slots text NOT NULL CHECK(slots IS JSON ARRAY), preview text NOT NULL UNIQUE,
      FOREIGN KEY(tenant,creator,id) REFERENCES sispace_state.teams
    );
    CREATE INDEX team_runs_by_team ON sispace_state.team_runs(tenant,creator,id);
    REVOKE ALL ON sispace_state.teams,sispace_state.team_operations,sispace_state.team_runs FROM PUBLIC,"${role}";
    GRANT SELECT,INSERT ON sispace_state.teams,sispace_state.team_operations,sispace_state.team_runs TO "${role}";
    GRANT UPDATE ON sispace_state.teams TO "${role}"`)
}

async function migrateOutbox(db: Client, role: string) {
  const tables = `sispace_state.synthetic_actions,
      sispace_state.synthetic_applications,
      sispace_state.synthetic_requests,
      sispace_state.synthetic_events`
  await db.query(`
    CREATE TABLE sispace_state.synthetic_actions(
      tenant text COLLATE "C" NOT NULL,
      aid text COLLATE "C" NOT NULL,
      business_key text COLLATE "C" NOT NULL,
      principal text COLLATE "C" NOT NULL,
      snapshot text COLLATE "C" NOT NULL,
      first_ref text COLLATE "C" NOT NULL,
      PRIMARY KEY (tenant,aid), UNIQUE (tenant,business_key)
    );
    CREATE TABLE sispace_state.synthetic_applications(
      tenant text COLLATE "C" NOT NULL,
      ref text COLLATE "C" NOT NULL,
      aid text COLLATE "C" NOT NULL,
      revision text COLLATE "C" NOT NULL,
      PRIMARY KEY (tenant,ref), FOREIGN KEY (tenant,aid) REFERENCES sispace_state.synthetic_actions
    );
    CREATE TABLE sispace_state.synthetic_requests(
      tenant text COLLATE "C" NOT NULL,
      principal text COLLATE "C" NOT NULL,
      command text COLLATE "C" NOT NULL,
      ref text COLLATE "C" NOT NULL,
      PRIMARY KEY (tenant,principal,command), FOREIGN KEY (tenant,ref) REFERENCES sispace_state.synthetic_applications
    );
    CREATE TABLE sispace_state.synthetic_events(
      tenant text COLLATE "C" NOT NULL,
      aid text COLLATE "C" NOT NULL,
      snapshot_version text COLLATE "C" NOT NULL,
      PRIMARY KEY (tenant,aid), FOREIGN KEY (tenant,aid) REFERENCES sispace_state.synthetic_actions
    );
    REVOKE ALL ON ${tables} FROM PUBLIC,"${role}";
    GRANT SELECT,INSERT ON ${tables} TO "${role}"`)
}

async function migrateProposals(db: Client, role: string) {
  await db.query(`
    CREATE TABLE sispace_state.proposal_requests(
      tenant text COLLATE "C", actor text COLLATE "C", request_id uuid,
      digest text COLLATE "C" NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
      created timestamptz NOT NULL, PRIMARY KEY(tenant,actor,request_id)
    );
    REVOKE ALL ON sispace_state.proposal_requests FROM PUBLIC,"${role}";
    GRANT INSERT ON sispace_state.proposal_requests TO "${role}"`)
}

async function migrateHandoffs(db: Client, role: string) {
  await db.query(`
    CREATE TABLE sispace_state.private_handoffs(
      id text PRIMARY KEY, room text NOT NULL REFERENCES sispace_state.private_rooms,
      principal text NOT NULL, version integer NOT NULL CHECK(version>0),
      action text NOT NULL CHECK(action IN ('request','claim','cancel','return','resume','stop')),
      operator text NOT NULL, digest text NOT NULL, created bigint NOT NULL, UNIQUE(room,version)
    );
    REVOKE ALL ON sispace_state.private_handoffs FROM PUBLIC,"${role}";
    GRANT SELECT,INSERT ON sispace_state.private_handoffs TO "${role}"`)
}

async function migratePrivateRooms(db: Client, role: string) {
  await db.query(`
    CREATE TABLE sispace_state.private_rooms(
      room text PRIMARY KEY, principal text NOT NULL, version integer NOT NULL CHECK(version>0),
      employee text, revision text NOT NULL, thread text
    );
    CREATE TABLE sispace_state.private_events(
      id text PRIMARY KEY, room text NOT NULL REFERENCES sispace_state.private_rooms,
      principal text NOT NULL, version integer NOT NULL, action text NOT NULL CHECK(action IN ('select','pause','ask')),
      employee text, digest text NOT NULL, created bigint NOT NULL
    );
    CREATE TABLE sispace_state.private_dispatches(
      id text PRIMARY KEY REFERENCES sispace_state.inbox, room text UNIQUE NOT NULL REFERENCES sispace_state.private_rooms
    );
    REVOKE ALL ON sispace_state.private_rooms,sispace_state.private_events,sispace_state.private_dispatches FROM PUBLIC,"${role}";
    GRANT SELECT,INSERT ON sispace_state.private_rooms,sispace_state.private_events,sispace_state.private_dispatches TO "${role}";
    GRANT UPDATE ON sispace_state.private_rooms TO "${role}";
    GRANT DELETE ON sispace_state.private_dispatches TO "${role}"`)
}

async function migrateState(db: Client, appRole: string) {
  await db.query(await readFile(new URL('./state.sql', import.meta.url), 'utf8'))
  await db.query(`INSERT INTO realm VALUES (1, replace(gen_random_uuid()::text,'-','') || replace(gen_random_uuid()::text,'-',''));
    GRANT USAGE ON SCHEMA sispace_state TO "${appRole}";
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA sispace_state TO "${appRole}";
    REVOKE INSERT, UPDATE, DELETE ON realm FROM "${appRole}";
    GRANT USAGE ON ALL SEQUENCES IN SCHEMA sispace_state TO "${appRole}";
    SET LOCAL search_path=pg_catalog,sispace,pg_temp`)
  await migrateOperations(db, appRole)
  await migrateProcedures(db,appRole)
  await db.query(addBinding)
  await checkCollaboration(db)
  await migrateTeams(db,appRole)
  await migratePrivateRooms(db,appRole)
  await migrateHandoffs(db,appRole)
  await migrateProposals(db,appRole)
  await migrateOutbox(db,appRole)
  await checkOutbox(db,appRole)
  await checkProposals(db,appRole)
  await checkPrivateRooms(db,appRole)
  await checkTeams(db,appRole)
  await checkProcedures(db,appRole)
  await db.query(markState)
}

// /1–4 均无逐份确认凭据。保留原段号和原始图谱用于重审，旧段 ID 不能返回正式读集。
async function publicationSchema(db: Client, role: string) {
  const app = '"' + role.replaceAll('"','""') + '"'
  await db.query(`
    SET LOCAL search_path=pg_catalog,sispace,pg_temp;
    CREATE TABLE sispace.materials (
      tenant text,employee text,owner_id text NOT NULL,id text,
      generation integer NOT NULL DEFAULT 0 CHECK(generation>=0),
      active integer CHECK(active IS NULL OR active=generation),
      restricted boolean NOT NULL DEFAULT false,
      revision integer NOT NULL DEFAULT 0, draft jsonb, checkpoint jsonb,
      PRIMARY KEY(tenant,employee,id), UNIQUE(tenant,employee,id,owner_id),
      UNIQUE(tenant,employee,id,active,restricted),
      FOREIGN KEY(tenant,employee,owner_id) REFERENCES employees(tenant,id,owner_id)
    );
    CREATE TABLE sispace.material_versions (
      tenant text,employee text,owner_id text NOT NULL,material text,generation integer,
      pending boolean NOT NULL, snapshot jsonb NOT NULL, evidence jsonb,
      PRIMARY KEY(tenant,employee,material,generation),
      FOREIGN KEY(tenant,employee,material,owner_id) REFERENCES materials(tenant,employee,id,owner_id)
    );
    CREATE TABLE sispace.publication_receipts (
      tenant text,employee text,owner_id text,material text NOT NULL,action text NOT NULL,request_key text,
      authority text NOT NULL,intent text NOT NULL,generation integer NOT NULL,
      PRIMARY KEY(tenant,owner_id,request_key),
      FOREIGN KEY(tenant,employee,material,owner_id) REFERENCES materials(tenant,employee,id,owner_id)
    );
    CREATE POLICY publication_migration ON knowledge TO CURRENT_USER USING(true);
    INSERT INTO materials(tenant,employee,owner_id,id,generation,restricted)
      SELECT tenant,employee,owner_id,coalesce(document_id,id),max(edition),true
      FROM knowledge GROUP BY tenant,employee,owner_id,coalesce(document_id,id);
    INSERT INTO material_versions(tenant,employee,owner_id,material,generation,pending,snapshot)
      SELECT tenant,employee,owner_id,coalesce(document_id,id),max(edition),true,
        jsonb_agg(jsonb_build_object('id',id,'title',title,'content',content,'graph',graph,
          'previousGraph',previous_graph,'documentId',document_id,'edition',edition,'revisedAt',revised_at)
          ORDER BY serial_no DESC)
      FROM knowledge GROUP BY tenant,employee,owner_id,coalesce(document_id,id);
    DELETE FROM knowledge;
    DROP POLICY publication_migration ON knowledge;
    ALTER TABLE knowledge ADD COLUMN material text NOT NULL, ADD COLUMN restricted boolean NOT NULL,
      ADD FOREIGN KEY(tenant,employee,material,edition,restricted)
        REFERENCES materials(tenant,employee,id,active,restricted);
    CREATE POLICY inspect_knowledge ON knowledge FOR SELECT USING (
      tenant=org() AND owner_id=actor() AND current_setting('sispace.scope',true)='read');
    ALTER POLICY manage_knowledge ON knowledge USING (
      tenant=org() AND owner_id=actor() AND current_setting('sispace.scope',true)='publication')
      WITH CHECK (tenant=org() AND owner_id=actor() AND current_setting('sispace.scope',true)='publication');
    ALTER POLICY graph_owner ON knowledge_keys WITH CHECK (
      tenant=org() AND current_setting('sispace.scope',true)='publication' AND EXISTS (
        SELECT FROM knowledge k WHERE k.tenant=knowledge_keys.tenant AND k.employee=knowledge_keys.employee
          AND k.id=knowledge_keys.source AND k.owner_id=actor() AND k.graph IS NOT NULL));
    ALTER POLICY graph_lookup ON knowledge_keys USING (
      tenant=org() AND (
        (current_setting('sispace.scope',true)='turn' AND binding(employee) IS NOT NULL) OR
        (current_setting('sispace.scope',true)='publication' AND binding(employee)=employee)));
    GRANT SELECT,INSERT ON materials,material_versions,publication_receipts TO ${app};
    GRANT UPDATE ON materials TO ${app}`)
  for (const table of ['materials','material_versions','publication_receipts']) {
    await db.query(`CREATE POLICY maintain ON ${table} USING (
        tenant=org() AND owner_id=actor() AND binding(employee)=employee AND current_setting('sispace.scope',true)='publication');
      ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
      ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`)
  }
}

const publishedWorkspace = 'SiSpace Next / PostgreSQL workspace / 5'
// 轮次只允许追加。稿号是首稿轮次，后续轮次只能指向同一私聊中的前一版本。
const drafting = `
  ALTER TABLE sispace.turns
    ADD COLUMN draft_scope text CHECK (draft_scope COLLATE "C" ~ '^[0-9a-f]{64}$'),
    ADD COLUMN draft_id text,
    ADD COLUMN draft_parent text,
    ADD COLUMN draft_sources text[],
    ADD FOREIGN KEY (tenant,uid,chat,draft_parent) REFERENCES sispace.turns,
    ADD CHECK ((draft_id IS NULL AND draft_parent IS NULL AND draft_sources IS NULL)
      OR (draft_id IS NOT NULL AND draft_scope IS NOT NULL AND draft_sources IS NOT NULL
        AND cardinality(draft_sources) BETWEEN 1 AND 6 AND (draft_parent IS NULL)=(draft_id=id)));
  CREATE UNIQUE INDEX draft_successor ON sispace.turns(tenant,uid,chat,draft_parent)
    WHERE draft_parent IS NOT NULL;`

export async function upgrade(connectionString: string) {
  if (!connectionString) throw new Error('缺少迁移连接配置')
  const db = new Client({ connectionString })
  await db.connect()
  try {
    await db.query(`BEGIN; SET LOCAL search_path=pg_catalog,pg_temp; SET LOCAL lock_timeout='5s'`)
    const target = await db.query(`SELECT pg_catalog.obj_description(n.oid,'pg_namespace') AS label FROM pg_namespace n
      WHERE n.nspname='sispace' AND n.nspowner=current_user::regrole AND current_user=session_user
        AND pg_catalog.obj_description(n.oid,'pg_namespace') IN ($1,$2,$3,$4,$5,$6)`,
      [workspaceLabel,unindexedWorkspace,indexedWorkspace,scopedWorkspace,annotatedWorkspace,publishedWorkspace])
    if (!target.rowCount) throw new Error('仅允许原所有者升级已标记的 Next 工作区')
    const state = await db.query(`SELECT pg_catalog.obj_description(oid,'pg_namespace') AS label FROM pg_catalog.pg_namespace
      WHERE nspname='sispace_state' AND nspowner=current_user::regrole
        AND pg_catalog.obj_description(oid,'pg_namespace') IN ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [proposalState,handoffState,selectionState,teamState,bindingState,stateLabel,previousState,operationsState,procedureState])
    if (!state.rowCount) throw Error('仅升级已统一存储的 Next 数据库，请保留旧 PostgreSQL 和本机目录')
    if ((target.rows[0].label !== unindexedWorkspace && state.rows[0].label === previousState)
      || (target.rows[0].label !== workspaceLabel && [procedureState,bindingState,teamState,selectionState,handoffState,proposalState,stateLabel].includes(state.rows[0].label)))
      throw Error('工作区与状态库的版本标记不匹配，请核对整库备份')
    const version = target.rows[0].label
    // 只识别由旧版迁移直接授予两张主表完整 DML 权限的唯一应用账号。
    // 不通过环境变量指定新授权对象，不读取原业务记录。
    const candidate = await db.query(`SELECT r.rolname FROM pg_class c
      CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid=a.grantee
      WHERE c.oid IN ('sispace_state.workflow_cases'::regclass,'sispace_state.schedules'::regclass)
        AND c.relowner=current_user::regrole AND a.grantor=c.relowner AND r.rolcanlogin
        AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication)
        AND NOT pg_has_role(r.oid,c.relowner,'MEMBER')
        AND has_table_privilege(r.oid,'sispace.knowledge','SELECT')
        AND has_table_privilege(r.oid,'sispace.knowledge','INSERT')
        AND has_table_privilege(r.oid,'sispace.knowledge','DELETE')
        AND a.privilege_type IN ('SELECT','INSERT','UPDATE','DELETE')
      GROUP BY r.rolname HAVING count(*)=8`)
    if (candidate.rowCount !== 1) throw Error('无法确定原应用角色，升级已停止，请核对授权。')
    const role = candidate.rows[0].rolname
    if (version !== workspaceLabel && version !== publishedWorkspace) {
      if (version !== annotatedWorkspace) await db.query(addPreviousGraph)
      if (version === unindexedWorkspace) {
        if (state.rows[0].label === previousState) await migrateOperations(db,role)
        await db.query(upgrades)
        await createGraphIndex(db,role,true)
      }
      await publicationSchema(db,role)
    }
    if (version !== workspaceLabel) await db.query(drafting)
    if ([previousState,operationsState].includes(state.rows[0].label)) await migrateProcedures(db,role)
    if (![bindingState,teamState,selectionState,handoffState,proposalState,stateLabel].includes(state.rows[0].label)) await db.query(addBinding)
    if (![teamState,selectionState,handoffState,proposalState,stateLabel].includes(state.rows[0].label)) await migrateTeams(db,role)
    if (![selectionState,handoffState,proposalState,stateLabel].includes(state.rows[0].label)) await migratePrivateRooms(db,role)
    if (![handoffState,proposalState,stateLabel].includes(state.rows[0].label)) await migrateHandoffs(db,role)
    if (![proposalState,stateLabel].includes(state.rows[0].label)) await migrateProposals(db,role)
    if (state.rows[0].label !== stateLabel) await migrateOutbox(db,role)
    await checkOutbox(db,role)
    await checkProposals(db,role)
    await checkPrivateRooms(db,role)
    await checkTeams(db,role)
    await checkCollaboration(db)
    // /6 缺失列或旧索引结构损坏必须停止，不能以空数据修补。
    await db.query(workspaceProbe)
    await db.query(`SELECT f.caseId,f.previous,f.reason,f.payload,c.task,c.snapshot
      FROM sispace_state.workflow_forms f, sispace_state.schedule_calendars c LIMIT 0`)
    await checkProcedures(db,role)
    if (state.rows[0].label !== stateLabel) await db.query(markState)
    if (target.rows[0].label !== workspaceLabel) await db.query(markWorkspace)
    await db.query('COMMIT')
  } finally {
    await db.end()
  }
}

// 独立迁移，只在全新数据库运行一次。服务端不调用此入口。
export async function migrate(connectionString: string, appRole: string) {
  if (!connectionString || !/^[a-z][a-z0-9_]{0,62}$/.test(appRole)) throw new Error('迁移配置无效')
  const db = new Client({ connectionString })
  await db.connect()
  try {
    await db.query('BEGIN; SET LOCAL search_path=pg_catalog,pg_temp')
    // 同名或既有业务库均不尝试接管，包括 public 中已有的表、类型与函数。
    const used = await db.query(`SELECT FROM pg_namespace n
      WHERE n.nspname NOT IN ('information_schema','pg_catalog','pg_toast') AND
        (n.nspname <> 'public' OR EXISTS (SELECT FROM pg_depend d
          WHERE d.refclassid='pg_namespace'::regclass AND d.refobjid=n.oid))
      LIMIT 1`)
    if (used.rowCount) throw new Error('初始化需要专用空库，请保留原库并检查连接')
    const role = await db.query(`SELECT FROM pg_roles WHERE rolname=$1 AND rolcanlogin
      AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
      AND NOT pg_has_role(rolname,current_user,'MEMBER')`, [appRole])
    if (!role.rowCount) throw new Error('请提供独立低权限应用角色')
    await db.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    await db.query(upgrades)
    await db.query(drafting)
    await db.query(addPreviousGraph)
    await createGraphIndex(db,appRole,false)
    const app = '"' + appRole + '"'
    await db.query(`
      GRANT USAGE ON SCHEMA sispace TO ${app};
      GRANT SELECT,INSERT ON ALL TABLES IN SCHEMA sispace TO ${app};
      GRANT UPDATE ON revisions,employees,guides,requests,chats TO ${app};
      GRANT DELETE ON knowledge,members TO ${app};`)
    await publicationSchema(db,appRole)
    await migrateState(db, appRole)
    await db.query(markWorkspace)
    await db.query('COMMIT')
  } finally {
    await db.end()
  }
}

if (import.meta.main) {
  const url = process.env.SISPACE_MIGRATION_URL ?? ''
  if (process.argv.length === 2) await migrate(url, process.env.SISPACE_APP_ROLE ?? '')
  else if (process.argv.length === 3 && process.argv[2] === '--upgrade') await upgrade(url)
  else throw new Error('用法为 node postgres/migrate.ts [--upgrade]')
}
