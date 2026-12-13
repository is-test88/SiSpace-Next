-- 迁移账号创建并持有对象，应用账号仅获得下方需要的权限。所有策略缺少上下文即拒绝。
CREATE SCHEMA sispace;
SET LOCAL search_path = pg_catalog, sispace;

CREATE FUNCTION sispace.org() RETURNS text LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('sispace.tenant',true),'') $$;
CREATE FUNCTION sispace.actor() RETURNS text LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('sispace.actor',true),'') $$;

CREATE TABLE sispace.revisions (tenant text PRIMARY KEY, revision uuid NOT NULL);
CREATE TABLE sispace.employees (
  tenant text, id text, owner_id text NOT NULL, name text NOT NULL,
  serial_no bigint GENERATED ALWAYS AS IDENTITY, stamp uuid NOT NULL DEFAULT gen_random_uuid(),
  PRIMARY KEY(tenant,id), UNIQUE(tenant,id,owner_id)
);
CREATE TABLE sispace.members (
  tenant text, employee text, owner_id text NOT NULL, member text, grant_id text NOT NULL,
  PRIMARY KEY(tenant,employee,member), CHECK (member <> owner_id),
  FOREIGN KEY(tenant,employee,owner_id) REFERENCES sispace.employees(tenant,id,owner_id)
);
CREATE TABLE sispace.guides (
  tenant text, employee text, owner_id text NOT NULL, instructions text NOT NULL,
  PRIMARY KEY(tenant,employee),
  FOREIGN KEY(tenant,employee,owner_id) REFERENCES sispace.employees(tenant,id,owner_id)
);
CREATE TABLE sispace.knowledge (
  tenant text, employee text NOT NULL, owner_id text NOT NULL, id text, title text NOT NULL, content text NOT NULL,
  serial_no bigint GENERATED ALWAYS AS IDENTITY, PRIMARY KEY(tenant,id),
  FOREIGN KEY(tenant,employee,owner_id) REFERENCES sispace.employees(tenant,id,owner_id)
);
CREATE INDEX knowledge_employee ON sispace.knowledge(tenant,employee,serial_no);

CREATE TABLE sispace.requests (
  tenant text, uid text, request_id text, employee text NOT NULL, binding text NOT NULL,
  fingerprint text NOT NULL, chat text, token uuid NOT NULL, expires timestamptz NOT NULL,
  state text NOT NULL CHECK(state IN ('running','completed','failed')),
  PRIMARY KEY(tenant,uid,request_id), FOREIGN KEY(tenant,employee) REFERENCES sispace.employees
);
CREATE UNIQUE INDEX one_active ON sispace.requests(tenant,uid,chat) WHERE state='running';
CREATE TABLE sispace.chats (
  tenant text, uid text, id text, employee text NOT NULL, binding text NOT NULL,
  title text NOT NULL, updated text NOT NULL, PRIMARY KEY(tenant,uid,id),
  FOREIGN KEY(tenant,employee) REFERENCES sispace.employees
);
CREATE TABLE sispace.turns (
  tenant text, uid text, chat text, id text, question text NOT NULL,
  asked text NOT NULL, answered text NOT NULL, serial_no bigint GENERATED ALWAYS AS IDENTITY,
  PRIMARY KEY(tenant,uid,chat,id), FOREIGN KEY(tenant,uid,chat) REFERENCES sispace.chats
);
CREATE INDEX turns_history ON sispace.turns(tenant,uid,chat,serial_no);
CREATE TABLE sispace.answers (
  tenant text, uid text, chat text, id text, body text NOT NULL,
  direct text[] NOT NULL, dependencies text[] NOT NULL, CHECK(direct <@ dependencies),
  PRIMARY KEY(tenant,uid,chat,id), FOREIGN KEY(tenant,uid,chat,id) REFERENCES sispace.turns
);

-- 授权成员可读员工名称、开场白和快捷问题。指令及知识分表，生成时按授权读取。
CREATE POLICY tenant_revision ON sispace.revisions USING (tenant=org());
CREATE POLICY manage_members ON sispace.members USING (tenant=org() AND owner_id=actor());
CREATE POLICY read_grant ON sispace.members FOR SELECT USING (tenant=org() AND member=actor());
CREATE POLICY manage_employees ON sispace.employees USING (tenant=org() AND owner_id=actor());
CREATE POLICY shared_employee ON sispace.employees FOR SELECT USING (
  tenant=org() AND EXISTS (SELECT FROM members m WHERE m.employee=employees.id AND m.member=actor())
);
CREATE FUNCTION sispace.binding(emp text) RETURNS text LANGUAGE sql STABLE
SET search_path=pg_catalog,sispace AS $$
  SELECT CASE WHEN owner_id=actor() THEN id ELSE
      (SELECT grant_id FROM members WHERE employee=emp AND member=actor()) END
  FROM employees WHERE id=emp
$$;
CREATE POLICY manage_guides ON sispace.guides USING (tenant=org() AND owner_id=actor());
CREATE POLICY manage_knowledge ON sispace.knowledge USING (tenant=org() AND owner_id=actor());
CREATE POLICY build_prompt ON sispace.guides FOR SELECT USING (
  tenant=org() AND current_setting('sispace.scope',true)='turn' AND binding(employee) IS NOT NULL
);
CREATE POLICY retrieve ON sispace.knowledge FOR SELECT USING (
  tenant=org() AND current_setting('sispace.scope',true) IN ('turn','history') AND binding(employee) IS NOT NULL
);
CREATE POLICY private_requests ON sispace.requests USING (
  tenant=org() AND uid=actor() AND binding=sispace.binding(employee)
);
CREATE POLICY private_chats ON sispace.chats USING (
  tenant=org() AND uid=actor() AND binding=sispace.binding(employee)
);
CREATE POLICY private_turns ON sispace.turns USING (
  tenant=org() AND uid=actor() AND EXISTS (SELECT FROM chats WHERE id=turns.chat)
);
-- private_answers 由 migrate.ts 和知识索引一起创建。没有策略时默认拒绝访问。

DO $$
DECLARE rel text;
BEGIN
  FOREACH rel IN ARRAY ARRAY['revisions','employees','members','guides','knowledge','requests','chats','turns','answers']
  LOOP
    EXECUTE format('ALTER TABLE sispace.%I ENABLE ROW LEVEL SECURITY', rel);
    EXECUTE format('ALTER TABLE sispace.%I FORCE ROW LEVEL SECURITY', rel);
  END LOOP;
END $$;
