# PostgreSQL 停服备份与恢复

正式实例的 `sispace` 和 `sispace_state` 位于同一个专用 PostgreSQL 库。使用一份整库备份保留组织标识、身份、工作区、排程、协作、复核和查重状态。模型、OIDC、数据库及渠道的连接凭据由密钥系统独立托管。按部署记录核对恢复库、原对象所有者、低权限应用角色和应用版本。

## 1. 停服和备份

关闭入口、调度、账号维护进程及其他数据库写入者。业务负责人登记在途、已提交和状态未知的原请求键、租户、目标及最后核对时间，按权限保存。DBA 记录写入停止时间、备份的快照时间和完成时间，核对实例及强制 RLS 表的整库读取权限。备份连接使用受控的 `PGSERVICE` 和权限 0600 的 `PGPASSFILE`。使用与服务器同主版本的数据库工具。

```sh
set -eu
umask 077
test ! -e "$DUMP"
PGSERVICE=sispace_backup pg_dump --format=custom --file="$DUMP"
pg_restore --list "$DUMP" >/dev/null
sha256sum "$DUMP"
```

通过组织的加密备份设施保存归档。归档完整写入并验证后才登记为可用恢复点，前一份有效备份保留。将独立校验摘要、备份对象与密钥版本、源库、两个 schema 标记、提交 SHA、应用与 PostgreSQL 镜像摘要、根依赖锁与官方 DSH 依赖锁摘要、部署配置版本一同记录。明文归档只保留在受保护的临时目录。

## 2. 恢复到隔离空库

运维先保全原库、原卷和有效备份，隔离所有外部入口。使用登记的密钥版本认证解密，整份通过后再校验归档目录和独立记录的 SHA-256。DBA 在经确认的独立 PostgreSQL 17 实例上从 `template0` 新建恢复库，并预建同名所有者和应用角色。保持应用、调度和其他写入者关闭。

### 只读识别与独立登记

DBA 从新实例的受信管理入口执行以下只读查询，独立记录系统标识、库名和库 OID。恢复操作人从该登记读取期望值。若恢复服务入口显示的值不同，停下核对连接。重新初始化的 PostgreSQL 有自己的系统标识。物理副本可能共享系统标识，使用复制环境时先由部署负责人确认实例身份可唯一识别，再选择独立初始化的逻辑恢复目标。

```sql
SELECT c.system_identifier::text AS system_id, d.datname, d.oid::text AS database_oid,
       obj_description(to_regnamespace('sispace'),'pg_namespace') AS workspace_label,
       obj_description(to_regnamespace('sispace_state'),'pg_namespace') AS state_label,
       (SELECT split_part(setting,'=',2) FROM pg_db_role_setting s, unnest(s.setconfig) setting
        WHERE s.setdatabase=d.oid AND s.setrole=0
          AND split_part(setting,'=',1)='sispace_recovery.stage') AS recovery_stage
FROM pg_control_system() c CROSS JOIN pg_database d
WHERE d.datname=current_database();
```

使用 PostgreSQL 17 原生工具。普通 PostgreSQL 部署先在维护 shell 定义下列连接方式，通过已备好的 `PGSERVICE` 配置和 `PGPASSFILE` 连接。Compose 使用[对应连接函数](../deployment/postgres.md#compose-恢复连接)。这两个函数各自接受标准输入中的归档或 SQL。

<!-- j1-connection -->
```sh
restore_psql() {
  PGSERVICE=sispace_restore psql "$@"
}
restore_render() {
  pg_restore --exit-on-error --no-publications --no-subscriptions --file=-
}
restore_list() {
  pg_restore --list
}
```

### 同连接验明空库后还原

从独立登记设置 `RESTORE_SYSTEM_ID`、`RESTORE_DB_NAME`、`RESTORE_DB_OID` 和本次唯一 `RESTORE_ID`。将 `RESTORE_WORKSPACE_LABEL`、`RESTORE_STATE_LABEL` 设为备份记录中的完整 schema 标记。`DUMP` 指向已验证的明文归档，`RESTORE_TMP_DIR` 是获准的私有临时目录。由有权读取实例标识及还原全部对象的 DBA 执行。先复制并定义以下函数，再按阶段运行后续命令。

<!-- j1-guard -->
```sh
restore_target_sql() {
  cat <<'SQL'
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL lock_timeout = '5s';
SELECT pg_advisory_xact_lock(hashtextextended('sispace-recovery',0));
SELECT NOT pg_is_in_recovery() AND current_setting('server_version_num')::int / 10000 = 17
       AND c.system_identifier::text = :'target_system'
       AND current_database()::text = :'target_db' AND d.oid::text = :'target_oid'
       AND :'recovery_id' ~ '^[A-Za-z0-9_-]{1,80}$' AS target_ok
FROM pg_control_system() c CROSS JOIN pg_database d
WHERE d.datname=current_database() AND NOT d.datistemplate
\gset
\if :target_ok
\else
DO $$ BEGIN RAISE EXCEPTION '恢复停止：实例、库名、库 OID 或恢复编号不符'; END $$;
\endif
SQL
}

restore_schema_sql() {
  cat <<'SQL'
SELECT count(*) = 2 AS labels_ok FROM pg_namespace
WHERE (nspname='sispace' AND obj_description(oid,'pg_namespace')=:'workspace_label')
   OR (nspname='sispace_state' AND obj_description(oid,'pg_namespace')=:'state_label')
\gset
\if :labels_ok
\else
DO $$ BEGIN RAISE EXCEPTION '恢复停止：双 schema 标记与本阶段登记不符'; END $$;
\endif
SQL
}

restore_isolation_sql() {
  cat <<'SQL'
SELECT NOT EXISTS (SELECT FROM pg_publication)
       AND NOT EXISTS (SELECT FROM pg_subscription WHERE subdbid=:'target_oid'::oid) AS isolated_ok
\gset
\if :isolated_ok
\else
DO $$ BEGIN RAISE EXCEPTION '恢复停止：目标库存在逻辑复制配置'; END $$;
\endif
SQL
}

restore_apply() (
  set -eu
  result=$(restore_psql -X -w -q -v ON_ERROR_STOP=1 \
    -v "target_system=$RESTORE_SYSTEM_ID" -v "target_db=$RESTORE_DB_NAME" \
    -v "target_oid=$RESTORE_DB_OID" -v "recovery_id=$RESTORE_ID" \
    -v "workspace_label=$RESTORE_WORKSPACE_LABEL" -v "state_label=$RESTORE_STATE_LABEL" \
    -v "restored_stage=restored:$RESTORE_ID" -v "sanitized_stage=sanitized:$RESTORE_ID" \
    --file=-)
  printf '%s\n' "$result" | grep -Fx '恢复事务已提交' ||
    { printf '%s\n' '未收到提交标记，请保持隔离并核对恢复阶段。' >&2; exit 1; }
)
```

以下步骤先在归档目录中拒绝发布或订阅条目，再完整生成还原 SQL。归档只生成 SQL，不让 `pg_restore` 另开连接。空库允许 PostgreSQL 默认对象和已准备的角色及授权。业务 schema、额外数据库对象或既有恢复阶段均会拒绝还原。同一事务在还原前和提交前检查当前库的发布与订阅。订阅只按目标库 OID 检查是否存在。检测到复制配置、归档来源异常或无法确认隔离时停止，重新取得经授权的归档或空库。提交前还核对两个标记并记录本次已恢复阶段。中途断流不会靠 EOF 提交。

<!-- j1-restore -->
```sh
(
  set -eu
  umask 077
  archive_sql=$(mktemp "$RESTORE_TMP_DIR/archive.XXXXXX")
  operation_sql=$(mktemp "$RESTORE_TMP_DIR/restore.XXXXXX") ||
    { rm -f "$archive_sql"; exit 1; }
  trap 'rm -f "$archive_sql" "$operation_sql"' EXIT
  restore_list < "$DUMP" > "$archive_sql"
  replication=$(LC_ALL=C awk '/^[0-9]+; [0-9]+ [0-9]+ (PUBLICATION|SUBSCRIPTION)( |$)/ { print "present" }' "$archive_sql")
  test -z "$replication" ||
    { printf '%s\n' '恢复停止：归档包含逻辑复制配置。' >&2; exit 1; }
  restore_render < "$DUMP" > "$archive_sql"
  {
    restore_target_sql
    restore_isolation_sql
    cat <<'SQL'
SELECT NOT EXISTS (SELECT FROM pg_namespace
         WHERE nspname NOT IN ('pg_catalog','pg_toast','information_schema','public'))
       AND NOT EXISTS (SELECT FROM pg_depend WHERE objid >= 16384)
       AND NOT EXISTS (SELECT FROM pg_largeobject_metadata)
       AND NOT EXISTS (SELECT FROM pg_db_role_setting s, unnest(s.setconfig) setting
         WHERE s.setdatabase=:'target_oid'::oid AND s.setrole=0
           AND split_part(setting,'=',1)='sispace_recovery.stage') AS empty_ok
\gset
\if :empty_ok
\else
DO $$ BEGIN RAISE EXCEPTION '恢复停止：目标库非空或已有恢复阶段'; END $$;
\endif
SQL
    cat "$archive_sql"
    restore_schema_sql
    restore_isolation_sql
    cat <<'SQL'
ALTER DATABASE :"target_db" SET sispace_recovery.stage TO :'restored_stage';
COMMIT;
\echo 恢复事务已提交
SQL
  } > "$operation_sql"
  restore_apply < "$operation_sql"
)
```

认证、摘要、归档读取、写入、进程或升级异常时，记录阶段与脱敏错误，保持目标隔离。由 DBA 核对事务已经结束、原库和有效备份仍可用。确认容量、密钥版本或归档问题后另建空目标，保全失败现场。收到提交结果前先查登记的库阶段，禁止凭超时直接重跑。

### 重验恢复阶段后处理旧登录与排程

旧版归档按其原标记允许还原。若需要升级，先由原所有者在已经还原的候选库停服执行受管升级，验证通过后把两个期望标记改为获准版本的登记值。升级异常时停在候选库，使用匹配的旧镜像、配置、密钥与原卷，或用旧版归档重建候选。获准按原版回退时使用原版程序、手册和原版标记。以下新版清理命令只接受工作区 /6 和状态库 /9，不能在旧状态库上执行。升级前核对快照之后的 SOP 修订和保存请求，整库回退会丢失这些新写入。恢复保持停服，核对草稿和回执主键、组织关联、原应用角色最小权限及同组织可见范围。由获准维护人按编号重开，按本人原键核对修订，未知时不得重发。

以下命令在同一事务内再次核对实例、库名、OID、当前库的复制隔离、两套 schema 标记及本次还原阶段。随后清除旧登录、暂停排程并将运行中记录转待人工核对。事务结束后阶段更新为已处理，重复执行会停止。业务已提交和未知结果均按原键核对。

缺失窗口未核清前，保持远程候选提取停发。运维在恢复或回退前隔离模型出站，不能仅凭服务就绪解除隔离。保留 sispace_state.proposal_requests，按组织、操作者、原请求号核对时间和摘要。占位只能证明受理，不能证明已出站、成功或产生费用。恢复点以后及 /7 或更早版本可能没有记录。管理员结合独立请求登记、路由用量和供应商账单人工核对，无法唯一对应时保持隔离。禁止删占位、换键或以再次调用试探。须确认缺失期间原键不会再投递且费用已核清，经负责人签收后才开放。没有自动补账或重放保护可覆盖缺失记录。

D3B 保留 synthetic_requests、synthetic_applications、synthetic_actions、synthetic_events 四表。停服冷备两个 schema 及匹配程序。升级失败保留原标记，回退只用同一恢复点的整库与原程序。禁止按旧草稿猜业务键。恢复后不注入写许可。仅按原经办人、原请求、申请版本、业务键、快照和事件逐项只读核对。登记齐全仅表示待处理。恢复点后、旧库 /8 及更早版本、缺行或查无均待核，交有权人对照独立登记核清缺失窗口。不得补造事件或重放申请。无外部发送入口。

状态库 /9 清理会暂停所有选择并清空当前线程。在途私聊问题转待核，保留原键、控制事件、账号代次摘要和发送占位。停掉全部收发，逐笔核对恢复点以后的事件和授权。不能证明未发送时禁止重发或删除占位。有交接记录的房间追加 stop，旧认领和授权失效。先按原对象核账，再由本人明确恢复并开始新对话。无交接记录的房间由本人重新选人。旧库 /5 无选择授权，升级不得推断或自动启用。回退须使用同一恢复点的双 schema 和匹配程序，不能让旧版绕过暂停。

/5 同步核对团队配置、墓碑、本人操作键、首轮关联与槽位。移除后重加不能恢复旧槽，原私聊分别核对。恢复协作记录时，按同一快照核对组织命名空间、本人原请求、分项顺序、状态、绑定和私聊引用。旧状态库 /3 的分项升级后绑定必须为空，不从当前员工反推。/4 快照有绑定的分项保留原值，禁止打印摘要、账号或问题。恢复后先在隔离环境由本人按原键和记录编号核对同一投影，确认无新增私聊、旧授权失效项仍匿名。快照后发生的撤权、路由调整、在途请求和结果未知项须另行对账，未恢复当前权限前保持停服。需回退时保全新增回执，成套恢复旧版程序、配置和两个 schema，未知结果不得补发。

<!-- j1-sanitize -->
```sh
(
  set -eu
  umask 077
  operation_sql=$(mktemp "$RESTORE_TMP_DIR/sanitize.XXXXXX")
  trap 'rm -f "$operation_sql"' EXIT
  {
    restore_target_sql
    restore_isolation_sql
    restore_schema_sql
    cat <<'SQL'
SELECT EXISTS (SELECT FROM pg_db_role_setting
  WHERE setdatabase=:'target_oid'::oid AND setrole=0
    AND ('sispace_recovery.stage=' || :'restored_stage')=ANY(setconfig)) AS phase_ok
\gset
\if :phase_ok
\else
DO $$ BEGIN RAISE EXCEPTION '恢复停止：本次还原尚未完成或已处理'; END $$;
\endif
-- 此步骤仅用于已登记并完成升级的工作区 /6、状态库 /9 目标。绕过 RLS 的恢复角色必须看见全部组织。
SET LOCAL row_security=off;
DO $$ BEGIN
  IF obj_description('sispace'::regnamespace,'pg_namespace') IS DISTINCT FROM 'SiSpace Next / PostgreSQL workspace / 6'
    OR obj_description('sispace_state'::regnamespace,'pg_namespace') IS DISTINCT FROM 'SiSpace Next / PostgreSQL state / 9' THEN
    RAISE EXCEPTION '恢复停止：仅允许工作区 /6 和状态库 /9';
  END IF;
  IF NOT (SELECT bool_and((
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
  ) v(t,cols,pk,kind,keys,parent,refs) JOIN pg_class c ON c.oid=t) THEN
    RAISE EXCEPTION '恢复停止：合成登记结构不匹配';
  END IF;
  IF NOT (SELECT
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
      OR (contype='c' AND pg_get_expr(conbin,conrelid)='(digest ~ ''^[0-9a-f]{64}$''::text)')))=2 AS ready) THEN
    RAISE EXCEPTION '恢复停止：候选请求结构不匹配';
  END IF;
  IF NOT (SELECT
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
  ))=10 AS ready) THEN
    RAISE EXCEPTION '恢复停止：私聊房间、事件或发送占位结构不匹配';
  END IF;
  IF NOT (SELECT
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
  ))=7 AS ready) THEN
    RAISE EXCEPTION '恢复停止：团队结构不匹配';
  END IF;
  IF NOT (SELECT EXISTS (
    SELECT FROM pg_attribute a JOIN pg_constraint c ON c.conrelid=a.attrelid AND c.conkey=ARRAY[a.attnum]
    WHERE a.attrelid='sispace_state.consultation_items'::regclass AND a.attname='binding'
      AND a.atttypid='text'::regtype AND a.attcollation='pg_catalog."C"'::regcollation
      AND NOT a.attisdropped AND NOT a.attnotnull AND NOT a.atthasdef
      AND c.contype='c' AND c.convalidated
      AND pg_get_expr(c.conbin,c.conrelid)='((binding IS NULL) OR (binding ~ ''^[0-9a-f]{64}$''::text))'
  ) AS ready) THEN
    RAISE EXCEPTION '恢复停止：协作分项绑定结构不匹配';
  END IF;
  IF NOT (SELECT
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
        JOIN pg_attribute ON attrelid=c.confrelid AND attnum=k.num ORDER BY pos)=ARRAY['org','id'])))=3 AS ready) THEN
    RAISE EXCEPTION '恢复停止：流程草稿、回执字段或关联键不匹配';
  END IF;
  IF (SELECT count(*) FROM pg_attribute WHERE attrelid='sispace.turns'::regclass
        AND NOT attisdropped AND ((attname IN ('draft_scope','draft_id','draft_parent') AND atttypid='text'::regtype)
          OR (attname='draft_sources' AND atttypid='text[]'::regtype))) <> 4
    OR NOT EXISTS (SELECT FROM pg_class WHERE oid='sispace.turns'::regclass AND relrowsecurity AND relforcerowsecurity)
    OR NOT EXISTS (SELECT FROM pg_index i WHERE indexrelid=to_regclass('sispace.draft_successor')
        AND indrelid='sispace.turns'::regclass AND indisunique AND indisvalid AND indisready
        AND pg_get_expr(indpred,indrelid)='(draft_parent IS NOT NULL)'
        AND ARRAY(SELECT pg_get_indexdef(i.indexrelid,n,true) FROM generate_series(1,i.indnkeyatts) n)
          = ARRAY['tenant','uid','chat','draft_parent'])
    OR NOT EXISTS (SELECT FROM pg_constraint c WHERE contype='f' AND convalidated
        AND conrelid='sispace.turns'::regclass AND confrelid=conrelid
        AND ARRAY(SELECT attname::text FROM unnest(c.conkey) WITH ORDINALITY k(num,pos)
          JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.num ORDER BY k.pos)
          = ARRAY['tenant','uid','chat','draft_parent']) THEN
    RAISE EXCEPTION '恢复停止：拟稿轮次结构不完整';
  END IF;
  IF EXISTS (SELECT FROM sispace.materials m WHERE m.active IS NOT NULL AND NOT EXISTS (
      SELECT FROM sispace.material_versions v WHERE (v.tenant,v.employee,v.material,v.generation)=
        (m.tenant,m.employee,m.id,m.active))) THEN
    RAISE EXCEPTION '恢复停止：请核对工作区版本、正式原文和历史快照';
  END IF;
END $$;
UPDATE sispace.material_versions v SET pending=true FROM sispace.materials m
 WHERE (v.tenant,v.employee,v.material,v.generation)=(m.tenant,m.employee,m.id,m.active);
DELETE FROM sispace.knowledge;
UPDATE sispace.materials SET generation=generation+(active IS NOT NULL)::int,
  active=NULL,checkpoint=NULL,revision=revision+1;
UPDATE sispace.employees SET stamp=gen_random_uuid();
UPDATE sispace.revisions SET revision=gen_random_uuid();
DELETE FROM sispace_state.sessions;
INSERT INTO sispace_state.private_handoffs(id,room,principal,version,action,operator,digest,created)
  SELECT 'restore-'||room||'-'||(version+1),room,principal,version+1,'stop','recovery','recovery',
    (extract(epoch FROM statement_timestamp())*1000)::bigint
  FROM sispace_state.private_rooms p
  WHERE EXISTS (SELECT FROM sispace_state.private_handoffs h WHERE h.room=p.room);
UPDATE sispace_state.private_rooms SET version=version+1,employee=NULL,thread=NULL;
UPDATE sispace_state.inbox i SET state='review' WHERE i.state='pending'
  AND EXISTS (SELECT FROM sispace_state.private_events e WHERE e.id=i.id);
UPDATE sispace_state.schedules SET nextAt=NULL, version=version+1 WHERE nextAt IS NOT NULL;
UPDATE sispace_state.schedule_runs SET state='review', reason='恢复后待人工核对' WHERE state='running';
ALTER DATABASE :"target_db" SET sispace_recovery.stage TO :'sanitized_stage';
COMMIT;
\echo 恢复事务已提交
SQL
  } > "$operation_sql"
  restore_apply < "$operation_sql"
)
```

### 资料隔离与重审

本步骤按无独立证据处理。先核验拟稿关联的四列、同私聊前版外键、唯一后继索引与强制行级安全，再更新员工代次使旧选材和派生稿失效。恢复窗口内的撤回、账号及路由代次未核清前保持拟稿入口关闭。恢复角色须获准操作两套 schema 的全部行，否则事务停止。所有现行版持久置为待核，正式原文和索引清零，全部试查凭证失效，旧版回执只供历史对账。重启后确认 `sispace.knowledge`、`sispace.knowledge_keys` 及 `materials.active IS NOT NULL` 均为零，逐份核对待核快照和原文段数。核验直接、桥接和历史引用、原请求键、私聊与开放接口回读不再提供旧答案。

先按下节的缺失窗口，对照独立于本次还原库的获准连续账本，逐一核对确认者、账号与成员授权代次、原文版本、范围、换版和撤回。缺失、冲突或窗口未关闭时保持隔离，禁止仅凭快照回执重新放行。仅在授权确认后由当前维护人从知识库恢复为草稿并重新试查、明确发布，生成新段号。排程与回传继续暂停，按业务签收逐项恢复。回退须停服成套恢复原镜像、两份锁对应制品、配置、密钥和整库，禁止给旧程序开放未经核对的快照。

## 3. 回读与放行

DBA 核对两个 schema 的标记、属主、记录数和低权限连接。应用负责人在隔离网络复查就绪、旧登录失效及重新登录、停用、跨组织拒绝、知识版本及撤回后的历史、计划暂停和在途待核。

业务负责人先区分两段记录。快照内按原私聊消息键查发送结果，用原开放接口请求标识查原结果，动作按原动作编号和目标查回执。已完成保留原结果，未知保留待核。快照后以中继、调用方和获准业务适配器的原始账本核对，查不到本地记录也须按原键查外部，禁止更换标识、自动重跑或补发。没有可靠回执，保持暂停并交原有权经办人核对。

运维记录快照时间 `T_snapshot` 和最后可能写入或外部受理的时间上界 `T_last`。可能遗漏的时间窗为 `(T_snapshot, T_last]`，上界时长为两者的非负差。恢复点时间无法精确定位时用已知最早时点，外部受理上界未知时保留未关闭窗口。应用负责人和业务负责人确认仍待核的对象及隔离措施，再由部署负责人批准入口切换与逐项放行。切流后若新目标曾接收写入，回退前先封存并按两次切换时点对账。

原先 PostgreSQL 与本机文件分开存储的实例，保留原库、主机目录和程序版本。新版启动和迁移入口不会自动接管旧分库。需要带旧记录升级时，另行核准并演练迁移，避免更换组织标识导致旧工作区不可见。

## 4. 自动恢复演练的范围

Linux 定向测试用真实 PostgreSQL 17 转储合成数据，在同一临时集群的新库验证截断、错误密钥、篡改、受控 `ENOSPC`、恢复客户端中断、旧版候选升级回滚及空库重试。两套 schema 回读时记录按原键核对的生成、发送、执行和排程增量。[Compose 新卷演练](../deployment/postgres.md#验证范围)另外使用两个隔离卷完成真实转储和还原成功路径。一次性密钥、写入故障和回执均来自测试设施。

演练记录样本数量、归档字节数、恢复点、转储开始到完成、还原开始到事务提交、回读开始到核验完成及审批放行时间。生产容量与恢复时间需在获准环境用组织备份设施实测，合成演练耗时仅用于该样本。
