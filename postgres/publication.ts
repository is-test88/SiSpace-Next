// 所有调用都在 Database.run 的 publication 事务内。使用租户写锁和锁后快照。
import {createHash, randomUUID} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import type {Library, Material, MaterialDraft, MaterialVersion, PublicationIntent, PublicationResult,
  SaveDraft, Source, Trial, TrialSide} from '../contracts.ts'
import {effectiveDate,validateGraph} from '../knowledge/ontology.ts'
import {documentParts,revisionParts,sourceView,type SourceRow} from '../platform/documents.ts'
import {ScopeChoice} from '../platform/evidence.ts'
import {field,missing,Problem,resourceId} from '../platform/validation.ts'
import {changed,owned,type Session} from './database.ts'
import {indexSources,retrieve} from './graph.ts'

export type Authority = {organization:string; version:number; verify:()=>void}
type Context = {db:Session; employee:string; user:string; stamp:string; grants:string; authority:string; audience:string[]}
type Checkpoint = {token:string; expires:number; question:string; digest:string; date:string; expanded:number[]}
type Row = Omit<Material,'versions'|'current'> & {checkpoint:Checkpoint|null}
const digest = (value:unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const invalid = (message:string):never => {throw new Problem(400,'INVALID_INPUT',message)}
function stale():never {throw new Problem(409,'KNOWLEDGE_CHANGED','资料或授权已变化，请重新读取并试查。')}
const conflict = ():never => {throw new Problem(409,'REQUEST_CONFLICT','请求键已用于其他操作，请核对原结果。')}

export async function context(db:Session,employee:string,account?:Authority):Promise<Context> {
  await owned(db,employee)
  const {user,tenant,stamp} = (await db.query(`SELECT actor() AS "user",org() AS tenant,stamp
    FROM employees WHERE id=$1 AND binding(id)=id`,[employee])).rows[0] ?? {}
  if (!user) missing()
  // 同库锁住当前账号代次。目录的原组织名只由已认证服务注入。
  if (account) {
    const lock = await db.query(`SELECT a.userid=actor() AND a.enabled=1 AND a.version=$2 AS permitted
      FROM sispace_state.accounts a JOIN sispace_state.realm d ON d.id=1
      WHERE a.tenantId=$1 AND (a.userId=actor() OR a.userId IN (SELECT member FROM members WHERE employee=$3))
      AND encode(sha256(convert_to(d.namespace || '/' || a.tenantId,'UTF8')),'hex')=org() ORDER BY a.userId FOR SHARE OF a`,
      [account.organization,account.version,employee])
    if (!lock.rows.some(r=>r.permitted)) missing()
    account.verify()
  }
  const grants = await db.query(`SELECT m.member,m.grant_id,a.version FROM members m
    LEFT JOIN sispace_state.accounts a ON a.tenantId=$2 AND a.userId=m.member AND a.enabled=1
    WHERE m.employee=$1 ORDER BY member`,[employee,account?.organization ?? null])
  return {db,employee,user,stamp,grants:digest(grants.rows),
    authority:digest([tenant,user,account?.version ?? 'local']),
    audience:[user,...grants.rows.filter(r=>!account || r.version).map(r=>r.member)]}
}

async function row(c:Context,id:string):Promise<Row> {
  const item = (await c.db.query<Row>(`SELECT id,generation,active,restricted,revision,draft,checkpoint
    FROM materials WHERE employee=$1 AND id=$2`,[c.employee,resourceId(id)])).rows[0]
  if (!item) missing()
  return item
}
function matches(r:Row,base:MaterialVersion) {
  if (r.revision!==base.revision || r.generation!==base.generation) stale()
}
export async function activeParts(c:Context,id:string) {
  const current = await c.db.query<SourceRow>(`SELECT id,title,content,document_id AS "documentId",edition,
    revised_at AS "revisedAt",graph,previous_graph AS "previousGraph",import_hash AS "importHash"
    FROM knowledge WHERE employee=$1 AND material=$2 ORDER BY serial_no DESC`,[c.employee,id])
  return current.rows
}
export async function library(c:Context):Promise<Library> {
  const materials = (await c.db.query<Material>(`SELECT id,generation,active,restricted,revision,draft
    FROM materials WHERE employee=$1 AND (generation>0 OR draft IS NOT NULL) ORDER BY id`,[c.employee])).rows
  const versions = await c.db.query(`SELECT v.material,v.generation,v.pending,
      snapshot->0->>'title' AS title, CASE WHEN v.generation=m.active THEN snapshot END AS snapshot
      FROM material_versions v JOIN materials m ON m.id=v.material AND m.employee=v.employee
      WHERE v.employee=$1 ORDER BY v.generation DESC`,[c.employee])
  const map = new Map(materials.map(r=>[r.id,Object.assign(r,{current:[] as Source[],versions:[] as Material['versions']})]))
  for (const {material,generation,pending,title,snapshot} of versions.rows) {
    const r = map.get(material)
    if (!r) continue
    if (r.active===generation) r.current=snapshot.map((s:SourceRow)=>sourceView(s))
    else r.versions.push({generation,pending,title})
  }
  return {materials,audience:c.audience}
}
function titleOf(parts:Source[]) {
  return parts.length>1 ? parts[0].title.replace(/ · 1\/\d+$/,'') : parts[0].title
}
async function inherits(c:Context,parts:Source[]) {
  // 按保留的原文顺序比对，不依赖标题、来源编号或组织外资料。
  const result=await c.db.query(`SELECT FROM material_versions v WHERE employee=$1
    AND (pending OR evidence->>'classification'='restricted')
    AND (SELECT string_agg(p->>'content','' ORDER BY n) FROM jsonb_array_elements(snapshot)
      WITH ORDINALITY AS pieces(p,n))=$2 LIMIT 1`,[c.employee,parts.map(p=>p.content).join('')])
  return !!result.rowCount
}
function annotate(parts:Source[],input:unknown,prior:Source[]) {
  try {
    const graphs=validateGraph(input,parts)
    return parts.map((p,i)=>{
      const prev=prior[i]
      return {...p,...(graphs[i] && {graph:graphs[i]}),
        ...(graphs.some(Boolean) && prev?.content===p.content && prev.graph && {previousGraph:prev.graph})}
    })
  } catch (error) {
    throw new Problem(400,'INVALID_GRAPH',error instanceof Error ? error.message : '请核对原文与标注。')
  }
}

export async function save(c:Context,input:SaveDraft):Promise<MaterialVersion> {
  const {db,employee}=c
  if (input.classification!==undefined && !['ordinary','restricted'].includes(input.classification)) invalid('请核对分类。')
  const id=input.base ? resourceId(input.base.id) : randomUUID()
  if (!input.base) await db.query('INSERT INTO materials(tenant,employee,owner_id,id) VALUES(org(),$1,actor(),$2)',[employee,id])
  const r=await row(c,id)
  if (input.base) matches(r,input.base)
  const active=await activeParts(c,id)
  const current=active.map(sourceView)
  const previous=r.draft?.parts ?? current
  let parts:Source[], hash:string|null, annotation=false
  switch (input.kind) {
    case 'manual': {
      if (previous.length>1) throw new Problem(409,'WHOLE_DOCUMENT_REQUIRED','多段资料需上传完整文件。')
      parts=revisionParts(input.title,{content:field(input.content,'资料正文',12000)}).parts
      hash=null
      break
    }
    case 'file': {
      const doc=input.base ? revisionParts(input.title,input.sections) : documentParts(input.title,input.sections)
      parts=doc.parts
      hash=doc.hash
      break
    }
    case 'restore': {
      const source=(await db.query(`SELECT snapshot FROM material_versions
        WHERE employee=$1 AND material=$2 AND generation=$3`,[employee,id,input.version])).rows[0]
      if (!source) missing()
      const old:Source[]=source.snapshot
      const doc=revisionParts(titleOf(old),old.map(p=>p.content))
      const facts=old.flatMap((p,i)=>p.graph?.facts.map(f=>({...f,part:i+1})) ?? [])
      parts=annotate(doc.parts,{version:1,confirmed:true,facts},[])
      hash=doc.hash
      break
    }
    case 'classification':
    case 'annotation': {
      if (!previous.length) stale()
      hash=r.draft ? r.draft.hash : active[0].importHash ?? null
      const plain=revisionParts(titleOf(previous),previous.map(p=>p.content)).parts
      parts=input.kind==='annotation' ? annotate(plain,input.graph,current) :
        plain.map((p,i)=>({...p,...(previous[i].graph && {graph:previous[i].graph}),
          ...(previous[i].previousGraph && {previousGraph:previous[i].previousGraph})}))
      annotation=input.kind==='annotation' || !!r.draft?.annotation
      break
    }
    default: return invalid('请选择草稿操作。')
  }
  if (hash && (await db.query('SELECT FROM knowledge WHERE employee=$1 AND import_hash=$2 AND material<>$3',
    [employee,hash,id])).rowCount) throw new Problem(409,'KNOWLEDGE_EXISTS','已有相同文档，请从原资料继续编辑。')
  if (input.kind==='file' && !input.base && (await db.query(
    `SELECT FROM materials WHERE employee=$1 AND draft->>'hash'=$2 LIMIT 1`,[employee,hash])).rowCount)
    throw new Problem(409,'KNOWLEDGE_EXISTS','已有相同文件草稿，请先核对原资料。')
  const inherited=r.restricted || !!r.draft?.inherited || await inherits(c,parts)
  const classification=input.classification ?? (inherited ? 'restricted' : r.draft?.classification)
  const draft:MaterialDraft={parts,hash,annotation,inherited,classification}
  await db.query(`UPDATE materials SET revision=revision+1,draft=$3,checkpoint=NULL
    WHERE employee=$1 AND id=$2`,[employee,id,draft])
  return {id,generation:r.generation,revision:r.revision+1}
}
export async function abandon(c:Context,base:MaterialVersion) {
  const r=await row(c,base.id)
  matches(r,base)
  if (!r.draft) stale()
  await c.db.query('UPDATE materials SET draft=NULL,checkpoint=NULL,revision=revision+1 WHERE employee=$1 AND id=$2',
    [c.employee,r.id])
}

function signature(c:Context,r:Row,date:string,question:string) {
  return digest(['publication',c.employee,c.authority,c.grants,c.stamp,r.id,r.generation,r.active,r.revision,r.draft,date,question])
}
function validate(draft:MaterialDraft|null) {
  if (!draft || !draft.classification) throw new Problem(409,'CLASSIFY','请先选择普通资料或限定资料。')
  const facts=draft.parts.flatMap((p,i)=>p.graph?.facts.map(f=>({...f,part:i+1})) ?? [])
  annotate(draft.parts,{version:1,confirmed:true,facts},[])
  if (draft.classification==='ordinary' && facts.some(f=>f.scope || f.policy || f.subjectId || f.objectId))
    throw new Problem(409,'CLASSIFY','包含限定关系，请选择限定资料，或先调整标注。')
  return draft
}
export async function trial(c:Context,base:MaterialVersion,text:string):Promise<Trial> {
  const r=await row(c,base.id)
  matches(r,base)
  if (r.draft && !r.draft.inherited && await inherits(c,r.draft.parts)) {
    await c.db.query(`UPDATE materials SET draft=draft || '{"inherited":true,"classification":"restricted"}'::jsonb,
      checkpoint=NULL,revision=revision+1 WHERE employee=$1 AND id=$2`,[c.employee,r.id])
    // 先按更严格的分类试查。用户须重新读取此修订，才能提交。
    r.draft.inherited=true
    r.draft.classification='restricted'
    r.revision++
  }
  const draft=validate(r.draft)
  const question=field(text,'试查问题',4000)
  const at=Date.now(), date=effectiveDate(question,at)
  const restricted=draft.classification==='restricted'
  async function side(proposed:boolean):Promise<TrialSide> {
    try {
      const sources=await retrieve(c.db,c.employee,question,undefined,at,
        proposed ? {material:r.id,parts:draft.parts,restricted} : undefined)
      return {sources}
    } catch (e) {
      if (!(e instanceof Problem) || e.code!=='KNOWLEDGE_AMBIGUOUS') throw e
      return {sources:[],reason:e.message,...(e instanceof ScopeChoice && {scopes:e.scopes,choice:e.choice})}
    }
  }
  const current=await side(false), proposed=await side(true)
  const old=(await activeParts(c,r.id)).map(sourceView)
  // 不能证明范围收窄时，保守地请负责人逐段复核可引用原文。
  const expanded=draft.parts.flatMap((p,i)=>{
    if (restricted && !p.graph) return []
    if (draft.inherited && !restricted) return [i+1]
    if (!old.length) return [i+1]
    return old[i]?.content===p.content && isDeepStrictEqual(old[i].graph,p.graph) ? [] : [i+1]
  })
  const token=randomUUID()
  const checkpoint:Checkpoint={token,expires:at+15*60_000,question,date,expanded,digest:signature(c,r,date,question)}
  await c.db.query('UPDATE materials SET checkpoint=$3 WHERE employee=$1 AND id=$2',[c.employee,r.id,checkpoint])
  return {token,current,proposed,date,expanded,classification:draft.classification!,audience:c.audience,user:c.user,revision:r.revision}
}

async function install(c:Context,r:Row,draft:MaterialDraft,proof:Checkpoint) {
  const {db,employee}=c
  const generation=r.generation+1,restricted=draft.classification==='restricted'
  const previous=(await activeParts(c,r.id))[0]?.id
  const root=randomUUID(),revisedAt=new Date().toISOString()
  const parts=draft.parts.map((p,i)=>({...p,id:i ? randomUUID() : root,
    ...(draft.parts.length>1 && {documentId:root}),...(generation>1 && {edition:generation,revisedAt})}))
  await db.query('DELETE FROM knowledge WHERE employee=$1 AND material=$2',[employee,r.id])
  await db.query(`UPDATE materials SET generation=$3,active=$3,restricted=$4,revision=revision+1,
    checkpoint=NULL,draft=NULL WHERE employee=$1 AND id=$2`,[employee,r.id,generation,restricted])
  await db.query(`INSERT INTO material_versions(tenant,employee,owner_id,material,generation,pending,snapshot,evidence)
    VALUES(org(),$1,actor(),$2,$3,false,$4,$5)`,[employee,r.id,generation,JSON.stringify(parts),
      {classification:draft.classification,authority:c.authority,date:proof.date,digest:proof.digest,revisedAt,expanded:proof.expanded}])
  await db.query(`INSERT INTO knowledge(tenant,employee,owner_id,id,title,content,document_id,import_hash,
      edition,revised_at,supersedes,graph,graph_revision,previous_graph,material,restricted)
    SELECT org(),$1,actor(),p->>'id',p->>'title',p->>'content',p->>'documentId',
      CASE WHEN pos=1 THEN $3::text END,$4,$5,CASE WHEN pos=1 THEN $6::text END,
      p->'graph',$7,p->'previousGraph',$8,$9
    FROM jsonb_array_elements($2) WITH ORDINALITY AS part(p,pos) ORDER BY pos DESC`,
    [employee,JSON.stringify(parts),draft.hash,generation,revisedAt,previous ?? null,draft.annotation,r.id,restricted])
  await indexSources(db,employee,parts)
}

export async function commit(c:Context,input:PublicationIntent,lookup=false):Promise<PublicationResult> {
  const {db,employee}=c
  const key=field(input.key,'请求键',128)
  const r=await row(c,input.id)
  const {action,token,confirmed,expanded}=input
  if (action!=='publish' && action!=='withdraw') invalid('请确认操作。')
  const intent=digest([employee,r.id,action,input.generation,input.revision,token,confirmed,expanded])
  const prior=(await db.query('SELECT * FROM publication_receipts WHERE request_key=$1',[key])).rows[0]
  const status={current:r.active,generation:r.generation}
  if (prior) {
    if (prior.authority!==c.authority) missing()
    if (prior.employee!==employee || prior.material!==r.id || prior.action!==action) conflict()
    if (prior.intent!==intent) conflict()
    return {...status,committed:prior.generation}
  }
  if (lookup) return {...status,committed:null}
  matches(r,input)
  if (confirmed!==true) invalid('请确认操作。')
  const generation=r.generation+1
  if (action==='publish') {
    const check=r.checkpoint
    if (!check || check.token!==token || Date.now()>=check.expires ||
        signature(c,r,effectiveDate(check.question),check.question)!==check.digest) stale()
    if (check.expanded.length && expanded!==true)
      throw new Problem(409,'EXPANSION','请单独确认新增可引用的原文和范围。')
    const draft=validate(r.draft)
    if (draft.hash && (await db.query('SELECT FROM knowledge WHERE employee=$1 AND import_hash=$2 AND material<>$3',
      [employee,draft.hash,r.id])).rowCount) stale()
    await install(c,r,draft,check)
  } else {
    if (!r.active) stale()
    await db.query('DELETE FROM knowledge WHERE employee=$1 AND material=$2',[employee,r.id])
    await db.query('UPDATE materials SET active=NULL,checkpoint=NULL,generation=$3 WHERE employee=$1 AND id=$2',
      [employee,r.id,generation])
  }
  await changed(db,employee)
  await db.query(`INSERT INTO publication_receipts(tenant,employee,owner_id,material,action,request_key,authority,intent,generation)
    VALUES(org(),$1,actor(),$2,$3,$4,$5,$6,$7)`,[employee,r.id,action,key,c.authority,intent,generation])
  return {committed:generation,current:action==='publish' ? generation : null,generation}
}
