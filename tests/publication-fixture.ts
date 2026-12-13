// 合成样本用与浏览器同一组业务函数完成草稿、分类、核对、发布。无正式表直写。
import {randomUUID} from 'node:crypto'
import type {Answer,Source} from '../contracts.ts'
import {annotationParts,documentParts,planRevision,revisionParts,sourceView,type RevisionInput,type SourceRow} from '../platform/documents.ts'
import {missing,resourceId,type Actor} from '../platform/validation.ts'
import {Database} from '../postgres/database.ts'
import {PgWorkspace as Workspace} from '../postgres/index.ts'
import {activeParts,commit,context,save,trial} from '../postgres/publication.ts'
export type {ReplyAuthorization} from '../postgres/index.ts'

export class PgWorkspace extends Workspace {
  #fixture:Database
  constructor(connection:string,answer:Answer) {
    super(connection,answer)
    this.#fixture=new Database(connection)
  }
  #closed=false
  override async close() {
    if (this.#closed) return
    this.#closed=true
    await Promise.all([super.close(),this.#fixture.close()])
  }
  addKnowledge(actor:Actor,employee:string,source:Pick<Source,'title'|'content'>) {
    return this.#publish(actor,employee,{kind:'manual',title:source.title,content:source.content}).then(rows=>rows[0])
  }
  importKnowledge(actor:Actor,employee:string,title:string,sections:string[]) {
    return this.#publish(actor,employee,{kind:'file',title,sections})
  }
  replaceKnowledge(actor:Actor,employee:string,root:string,title:string,input:RevisionInput,verify=()=>{}) {
    return this.#publish(actor,employee,Array.isArray(input) ? {kind:'file',title,sections:input} :
      {kind:'manual',title,content:input.content},resourceId(root),verify)
  }
  publishGraph(actor:Actor,employee:string,root:string,graph:unknown,verify=()=>{}) {
    return this.#publish(actor,employee,{kind:'annotation',graph},resourceId(root),verify)
  }
  async #publish(actor:Actor,employee:string,change:
    {kind:'manual';title:string;content:string}|{kind:'file';title:string;sections:string[]}|{kind:'annotation';graph:unknown},
    root?:string,verify=()=>{}) {
    return this.#fixture.run(actor,'publication',async db=>{
      const c=await context(db,employee)
      verify()
      let base
      let restricted=false
      if (root) {
        const rows=await db.query<SourceRow & {material:string}>(`SELECT id,title,content,document_id AS "documentId",edition,
          revised_at AS "revisedAt",supersedes,graph,previous_graph AS "previousGraph",graph_revision AS "graphRevision",
          import_hash AS "importHash",material FROM knowledge WHERE employee=$1 AND material=(
            SELECT material FROM knowledge WHERE employee=$1 AND (id=$2 OR supersedes=$2) LIMIT 1)
          ORDER BY serial_no DESC`,[employee,root])
        const next=change.kind==='annotation' ? annotationParts(root,rows.rows,change.graph) :
          revisionParts(change.title,change.kind==='file' ? change.sections : {content:change.content})
        restricted=next.parts.some(p=>p.graph?.facts.some(f=>f.scope || f.policy || f.subjectId || f.objectId))
        const dupe=(await db.query('SELECT id FROM knowledge WHERE employee=$1 AND import_hash=$2',[employee,next.hash])).rows[0]
        const plan=planRevision(root,rows.rows,dupe?.id,next)
        if (!plan.write) return plan.parts
        base=(await db.query('SELECT id,generation,revision FROM materials WHERE employee=$1 AND id=$2',
          [employee,rows.rows[0].material])).rows[0]
      } else if (change.kind==='file') {
        const {hash}=documentParts(change.title,change.sections)
        const prior=(await db.query('SELECT material FROM knowledge WHERE employee=$1 AND import_hash=$2',[employee,hash])).rows[0]
        if (prior) return (await activeParts(c,prior.material)).map(sourceView)
      }
      const saved=await save(c,{...change,base,classification:restricted ? 'restricted' : 'ordinary'})
      const {token}=await trial(c,saved,'【日期：2026-01-01】合成资料核对')
      await commit(c,{...saved,key:randomUUID(),action:'publish',confirmed:true,expanded:true,token})
      verify()
      return (await activeParts(c,saved.id)).map(sourceView)
    })
  }
  async revokeKnowledge(actor:Actor,employee:string,id:string) {
    await this.#fixture.run(actor,'publication',async db=>{
      const c=await context(db,employee)
      const base=(await db.query(`SELECT m.id,m.generation,m.revision FROM materials m JOIN knowledge k
        ON k.material=m.id AND k.employee=m.employee WHERE m.employee=$1 AND k.id=$2`,[employee,id])).rows[0]
      if (!base) missing()
      await commit(c,{...base,key:randomUUID(),action:'withdraw',confirmed:true})
    })
  }
}

// 仅测试库降至早期真实结构，禁止只改版本标记留下新表。
export const publishedSchema=`
  ALTER TABLE sispace.turns DROP COLUMN draft_scope,DROP COLUMN draft_id,
    DROP COLUMN draft_parent,DROP COLUMN draft_sources;
`
export const legacySchema=publishedSchema+`
  DROP POLICY inspect_knowledge ON sispace.knowledge;
  ALTER TABLE sispace.knowledge DROP COLUMN material,DROP COLUMN restricted;
  DROP TABLE sispace.material_versions,sispace.publication_receipts,sispace.materials;
`

// HTTP 用例显式请求保存、分类、试查、确认及原键重放。保留调用者的原始断言。
type Call=(path:string,data?:object,status?:number,method?:string)=>Promise<any>
export function publicationClient(call:Call) {
  const anchors=new Map<string,import('../contracts.ts').MaterialVersion>()
  const previous=new Map<string,{target:string;intent:import('../contracts.ts').PublicationIntent}>()
  return async(path:string,data?:object,status=200,method=data===undefined?'GET':'POST')=>{
    const match=path.match(/^(employees\/[^/]+\/knowledge)(?:\/([^/]+)(?:\/(replace|graph))?)?$/)
    if (!match || method==='GET' || match[2]==='preview' || status===404) return call(path,data,status,method)
    const [,root,source,suffix]=match
    const materials=async()=> (await call(root+'/library')).materials as import('../contracts.ts').Material[]
    const id=source==='import'?undefined:source
    const item=id ? (await materials()).find(r=>r.current[0]?.id===id) : undefined
    if (id && !item) {
      const replay=previous.get(JSON.stringify([path,data]))
      if (!replay || status===409) {
        const old=anchors.get(id)
        if (!old) throw Error('缺少原资料代次')
        return call(root+'/draft',{kind:'classification',base:old,classification:'ordinary'},status)
      }
      const result=await call(root+'/publish',replay.intent)
      if (result.committed!==result.current) throw Error('重放回执版本不符')
      return (await materials()).find(r=>r.id===replay.target)!.current
    }
    const base=item && {id:item.id,generation:item.generation,revision:item.revision}
    if (base && id) anchors.set(id,base)
    if (method==='DELETE' && base)
      return call(root+'/'+base.id,{...base,action:'withdraw',key:randomUUID(),confirmed:true},status,'DELETE')
    const request={...(suffix==='graph'?{graph:data}:data),intent:'draft',...(base && {base:JSON.stringify(base)})}
    const target=base ? root+'/'+base.id+(suffix?'/'+suffix:'') : path
    const saved=await call(target,request,status>=400?status:200,method)
    if (status>=400) return saved
    if (saved.state!=='draft') throw Error('未保存草稿')
    const classified=await call(root+'/draft',{kind:'classification',base:saved.base,
      classification:suffix==='graph'?'restricted':'ordinary'})
    const checked=await call(root+'/trial',{base:classified.base,question:'【日期：2026-01-01】合成资料核对'})
    const intent={...classified.base,action:'publish',confirmed:true,expanded:true,key:randomUUID(),token:checked.token}
    const receipt=await call(root+'/publish',intent)
    if (!receipt.committed || receipt.committed!==receipt.current) throw Error('未取得有效发布回执')
    previous.set(JSON.stringify([path,data]),{target:intent.id,intent})
    const rows=(await materials()).find(r=>r.id===intent.id)!.current
    return !source?rows[0]:rows
  }
}
