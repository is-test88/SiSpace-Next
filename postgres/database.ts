import { checkOutbox, checkProposals, checkPrivateRooms, checkTeams, checkCollaboration, stateLabel, workspaceLabel } from './state.ts'
import { Pool, type PoolClient } from 'pg'
import { principal, missing, resourceId, type Actor } from '../platform/validation.ts'

// /6 在不可变私聊轮次上绑定拟稿版本。每个事务均拒绝旧标记。
export { workspaceLabel }
export const workspaceProbe = `SELECT t.draft_scope,t.draft_id,t.draft_parent,t.draft_sources,g.model_id,c.model_binding,e.welcome,e.starters,k.document_id,k.import_hash,
  k.material,k.restricted,d.active,d.revision,d.draft,d.checkpoint,v.snapshot,r.intent,k.edition,k.revised_at,k.supersedes,k.graph,k.graph_revision,k.previous_graph,i.tenant,i.employee,i.source,i.token
  FROM sispace.turns t,sispace.guides g, sispace.chats c, sispace.employees e, sispace.knowledge k, sispace.knowledge_keys i,
    sispace.materials d,sispace.material_versions v,sispace.publication_receipts r LIMIT 0`
export type Session = PoolClient
export class Database {
  #pool: Pool
  #schemaReady = false

  constructor(connectionString: string) {
    if (!connectionString) throw new Error('缺少 PostgreSQL 连接配置')
    this.#pool = new Pool({ connectionString, max: 10, connectionTimeoutMillis: 5000 })
    this.#pool.on('error', () => console.error('PostgreSQL 空闲连接断开'))
  }

  close() { return this.#pool.end() }

  async run<T>(actor: Actor, scope: 'read' | 'write' | 'publication' | 'turn' | 'history' | 'proposal',
    action: (db: Session) => Promise<T>): Promise<T> {
    const { tenantId, userId } = principal(actor)
    const db = await this.#pool.connect()
    let broken = false
    try {
      // 拿到租户锁后的语句必须看到等待期间已提交的撤权，不能沿用锁前角色检查的快照。
      await db.query(`BEGIN ISOLATION LEVEL READ COMMITTED; SET LOCAL search_path=pg_catalog,sispace,pg_temp;
        SET LOCAL row_security=on; SET LOCAL statement_timeout='15s'`)
      const role = await db.query(`SELECT r.rolname FROM pg_roles r, pg_namespace n
        WHERE n.nspname='sispace' AND pg_catalog.obj_description(n.oid,'pg_namespace')=$1
        AND EXISTS (SELECT FROM pg_namespace st WHERE st.nspname='sispace_state' AND st.nspowner=n.nspowner
          AND pg_catalog.obj_description(st.oid,'pg_namespace')=$2)
        AND r.rolname=current_user AND current_user=session_user
        AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication)
        AND NOT pg_has_role(r.oid,n.nspowner,'MEMBER')`, [workspaceLabel,stateLabel])
      if (!role.rowCount) throw new Error('需要已标记并迁移的 Next 数据库和独立低权限应用角色')
      // 启动探针也走这里。缺少迁移时立即停止，不等到首次提问或导入才发现。
      if (!this.#schemaReady) {
        await checkCollaboration(db)
        await checkProposals(db,role.rows[0].rolname)
        await checkOutbox(db,role.rows[0].rolname)
        await checkPrivateRooms(db,role.rows[0].rolname)
        await checkTeams(db,role.rows[0].rolname)
        await db.query(workspaceProbe)
        this.#schemaReady = true
      }
      await db.query(`SELECT set_config('sispace.tenant',$1,true),set_config('sispace.actor',$2,true),
        set_config('sispace.scope',$3,true)`, [tenantId, userId, scope])
      // 仅短事务持锁。配置变更与提交互斥，不同用户可并行生成。
      const lock = scope === 'write' || scope === 'publication' ? 'pg_advisory_xact_lock' : 'pg_advisory_xact_lock_shared'
      await db.query(`SELECT ${lock}(hashtextextended($1,0))`, [tenantId])
      if (scope === 'turn') {
        await db.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', [tenantId,userId])
      }
      const result = await action(db)
      await db.query('COMMIT')
      return result
    } catch (error) {
      try { await db.query('ROLLBACK') } catch { broken = true }
      throw error
    } finally {
      db.release(broken)
    }
  }
}

export async function owned(db: Session, id: string) {
  const result = await db.query('SELECT FROM employees WHERE id=$1 AND owner_id=actor()', [resourceId(id)])
  if (!result.rowCount) missing()
}

export async function changed(db: Session, employee?: string) {
  if (employee) await db.query('UPDATE employees SET stamp=gen_random_uuid() WHERE id=$1', [employee])
  await db.query(`INSERT INTO revisions VALUES(org(),gen_random_uuid())
    ON CONFLICT(tenant) DO UPDATE SET revision=EXCLUDED.revision`)
}
