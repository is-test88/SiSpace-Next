import {randomUUID} from 'node:crypto'
import type { PostgresState } from '../postgres/state.ts'
import type {FeatureContext} from '../features.ts'
import {field, missing, Problem, type Actor} from '../platform/validation.ts'

export type Memo = {id: string; title: string; text: string; revised: number; version: string}
export type Activity = {area: string; method: string; at: number; status: number}
export type Notebook = {notes: Memo[]; events: Activity[]}

// 只保留用户主动保存的内容。独立于知识库，运行器无法读取此表。
export class Personal {
  #db: PostgresState
  #now: () => number
  constructor(db: PostgresState, now: () => number) {
    this.#db = db
    this.#now = now
  }

  record(actor: Actor, path: string, method: string, status: number) {
    const area = path.split('/')[2]
    if (!['employees','turns','models','workflows','collaboration','schedules','personal','logout','attachments'].includes(area)
        || !['POST','PATCH','DELETE'].includes(method)) return
    const {tenantId: org, userId: user} = actor
    this.#db.prepare('INSERT INTO personal_activity(org,actor,area,method,at,status) VALUES($1,$2,$3,$4,$5,$6)')
      .run(org,user,area,method,this.#now(),status)
    this.#db.prepare(`DELETE FROM personal_activity WHERE org=$1 AND actor=$2 AND seq<=
      (SELECT seq FROM personal_activity WHERE org=$3 AND actor=$4 ORDER BY seq DESC LIMIT 1 OFFSET 100)`)
      .run(org,user,org,user)
  }
  handle({actor, verify, path, method, body}: FeatureContext): Notebook {
    verify()
    const {tenantId: org, userId: user} = actor
    const changed = () => { throw new Problem(409,'NOTE_CHANGED','内容已变更或不可用，请重新读取。') }
    const bad = () => { throw new Problem(400,'INVALID_INPUT','请检查备忘内容和版本。') }
    if (path) missing()
    if (method === 'POST') {
      if (Object.keys(body).some(key => !['title','text','id','version'].includes(key))) bad()
      const title = field(body.title,'标题',50)
      const text = field(body.text,'内容',1200)
      if (body.id !== undefined || body.version !== undefined) {
        const id = field(body.id,'备忘标识',36)
        const version = field(body.version,'版本',36)
        if (!this.#db.prepare(`UPDATE personal_notes SET title=$1,text=$2,revised=$3,version=$4
          WHERE org=$5 AND actor=$6 AND id=$7 AND version=$8`)
          .run(title,text,this.#now(),randomUUID(),org,user,id,version).changes) changed()
      } else if (!this.#db.prepare(`INSERT INTO personal_notes SELECT $1,$2,$3,$4,$5,$6,$7
          WHERE (SELECT count(*) FROM personal_notes WHERE org=$8 AND actor=$9) < 60`)
          .run(org,user,randomUUID(),title,text,this.#now(),randomUUID(),org,user).changes) {
        throw new Problem(409,'NOTE_LIMIT','最多保存 60 条，请先清理不用的备忘。')
      }
    } else if (method === 'DELETE') {
      if (Object.keys(body).some(key => !['id','version'].includes(key))) bad()
      if (!this.#db.prepare('DELETE FROM personal_notes WHERE org=$1 AND actor=$2 AND id=$3 AND version=$4')
        .run(org,user,field(body.id,'备忘标识',36),field(body.version,'版本',36)).changes) changed()
    } else if (method !== 'GET') missing()
    return {
      notes: this.#db.prepare('SELECT id,title,text,revised,version FROM personal_notes WHERE org=$1 AND actor=$2 ORDER BY revised DESC,rowid DESC')
        .all(org,user) as Memo[],
      events: this.#db.prepare('SELECT area,method,at,status FROM personal_activity WHERE org=$1 AND actor=$2 ORDER BY seq DESC LIMIT 100')
        .all(org,user) as Activity[],
    }
  }
}
