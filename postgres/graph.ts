import { createHash } from 'node:crypto'
import type { ClientBase } from 'pg'
import type { Source } from '../contracts.ts'
import { canonical, entryPoints, nodeKey, queryText, relations, type Graph } from '../knowledge/ontology.ts'
import { graphEvidence, lexical, lexicalEligible } from '../platform/evidence.ts'
import type { Session } from './database.ts'

// 索引只产生候选。查找摘要使用规范名的末六个 Unicode 码点，短名称使用全名。
// 名称、词界、别名和方向由共享本体复核。相同词尾不会直接建立关系。
const width = 6
const batchSize = 1024 * width
const subjectKinds = new Set(Object.values(relations).map(r => r.from))
const mention = (name: string) => 'm' + createHash('sha256').update(name).digest('hex')
// 显式标识和名称互不替代。无标识事实仍产生 /2、/3 原有的出边键。
const outgoing = (kind: string, name: string, id?: string) =>
  'n' + createHash('sha256').update(nodeKey(kind,name,id)).digest('hex')
const scopedRoot = (scope: string | undefined, token: string) => canonical(scope ?? '') + '\0' + token

function graphTokens(graph: Graph): string[] {
  if (graph.version !== 1 || !graph.facts.length) throw Error('不支持的知识图谱版本或空标注')
  const tokens = new Set<string>()
  for (const fact of graph.facts) {
    if (!Object.hasOwn(relations, fact.relation)) throw Error('知识图谱中存在未定义关系')
    for (const name of [fact.subject,...fact.aliases,fact.object]) {
      tokens.add(mention([...canonical(name)].slice(-width).join('')))
    }
    tokens.add(outgoing(relations[fact.relation].from,fact.subject,fact.subjectId))
  }
  return [...tokens]
}

type Entry = {id: string; graph?: Graph}
type Row = {tenant: string; employee: string; id: string; graph: Graph}

// 升级时读一批写一批，运行时和知识写入共用同一个事务。原段落删除时由外键清理。
export async function indexBatch(db: ClientBase, rows: Row[]) {
  if (!rows.length) return
  await db.query(`INSERT INTO sispace.knowledge_keys(tenant,employee,source,token)
    SELECT tenant, employee, id, unnest(tokens)
    FROM jsonb_to_recordset($1::jsonb) AS r(tenant text, employee text, id text, tokens text[])`,
    [JSON.stringify(rows.map(({tenant,employee,id,graph}) => ({tenant,employee,id,tokens:graphTokens(graph)})))])
}

export async function indexSources(db: Session, employee: string, parts: Entry[]) {
  if (!parts.some(p => p.graph)) return
  const {tenant} = (await db.query('SELECT org() AS tenant')).rows[0]
  await indexBatch(db,parts.flatMap(({id,graph}) => graph ? [{tenant,employee,id,graph}] : []))
}

type Candidate = {id: string; graph: Graph; serial_no: string}

function nameKeys(text: string) {
  const chars = [...text]
  const keys = new Set<string>()
  for (let i=0; i<chars.length; i++) {
    let key = ''
    for (let j=i; j<Math.min(i+width,chars.length); j++) {
      key += chars[j]
      keys.add(key)
    }
  }
  return [...keys].map(mention)
}

type Overlay = { material:string; parts:Source[]; restricted:boolean }
async function lookup(db: Session, employee: string, keys: string[], overlay?: Overlay) {
  // 两侧都限定组织与员工。按来源去重，完整关系链确定前不截断。
  const result = await db.query<Candidate>(`SELECT k.id,k.graph,k.serial_no FROM knowledge k
    WHERE k.tenant=org() AND k.employee=$1 AND k.material IS DISTINCT FROM $3 AND k.graph IS NOT NULL AND k.id=ANY(ARRAY(
      SELECT i.source FROM knowledge_keys i WHERE i.tenant=org() AND i.employee=$1
      AND i.token=ANY($2::text[])))`, [employee,keys,overlay?.material ?? null])
  // 草稿尚未建索引。每一跳都在相同的候选键上替换整份资料，含新增的桥接节点。
  if (overlay) {
    const wanted = new Set(keys)
    overlay.parts.forEach(({id,graph},i) => {
      if (graph && graphTokens(graph).some(k => wanted.has(k)))
        result.rows.push({id,graph,serial_no:String(2n**63n+BigInt(overlay.parts.length-i))})
    })
  }
  return result.rows
}

async function candidates(db: Session, employee: string, text: string, overlay?:Overlay) {
  const query = queryText(text)
  const unique = new Map<string,Candidate>()
  // 先按完整问题生成所有连续短串，再分批查询去重后的键。跨批边界的名称也能命中。
  async function load(keys: string[]) {
    for (let i=0; i<keys.length; i+=batchSize) {
      for (const row of await lookup(db,employee,keys.slice(i,i+batchSize),overlay)) unique.set(row.id,row)
    }
  }
  await load(nameKeys(query))
  const roots = new Set<string>()
  const next = new Set<string>()
  for (const {graph} of unique.values()) for (const fact of graph.facts) {
    const hit = entryPoints(query,fact)
    if (!hit.subject && !hit.object) continue
    const {from,to} = relations[fact.relation]
    // 同主体的竞争版本和适用条件可能在别处。直接点名某份旧材料时也须核对这些事实。
    const source = outgoing(from,fact.subject,fact.subjectId)
    next.add(source)
    if (hit.subject && fact.subjectId) roots.add(scopedRoot(fact.scope,source))
    if (!subjectKinds.has(to)) continue
    const target = outgoing(to,fact.object,fact.objectId)
    next.add(target)
    if (hit.object && fact.objectId) roots.add(scopedRoot(fact.scope,target))
  }
  await load([...next])
  // 旧称、别名或客体名称命中的有标识节点，其余出边可能用另一名称。
  // 仅为这些直接命中的节点补齐第二跳，不以普通中间节点为新入口。
  if (roots.size) {
    const bridges = new Set<string>()
    for (const {graph} of unique.values()) for (const fact of graph.facts) {
      const {from,to} = relations[fact.relation]
      if (!fact.subjectId || !subjectKinds.has(to)) continue
      if (!roots.has(scopedRoot(fact.scope,outgoing(from,fact.subject,fact.subjectId)))) continue
      const target = outgoing(to,fact.object,fact.objectId)
      if (!next.has(target)) bridges.add(target)
    }
    await load([...bridges])
  }
  return [...unique.values()].sort((a,b) => Number(BigInt(b.serial_no) - BigInt(a.serial_no)))
}

// 调用方已经核对授权并持有租户共享锁。只将最终命中的原文传出事务。
export async function retrieve(db: Session, employee: string, text: string, track?: (id: string) => void,
  at?:number, overlay?:Overlay, pool?:Source[]): Promise<Source[]> {
  const ids = graphEvidence(text,await candidates(db,employee,text,overlay),track,at)
  if (!ids.length) {
    // 关键词不能绕过实体身份、范围和政策条件，任一事实受限就排除该段原文。
    const all = await db.query<Source>(`SELECT id,title,content FROM knowledge
      WHERE tenant=org() AND employee=$1 AND material IS DISTINCT FROM $2 AND NOT restricted AND (graph IS NULL OR NOT graph @? '$.facts[*] ? (
        exists(@.scope) || exists(@.policy) || exists(@.subjectId) || exists(@.objectId))')
      ORDER BY serial_no DESC`,[employee,overlay?.material ?? null])
    if (overlay && !overlay.restricted) all.rows.unshift(...overlay.parts.filter(lexicalEligible)
      .map(({id,title,content})=>({id,title,content})))
    const hits = lexical(text,all.rows,pool ? 12 : 3)
    pool?.push(...hits)
    return hits.slice(0,3)
  }
  const result = await db.query<Source>(`SELECT id,title,content FROM knowledge
    WHERE tenant=org() AND employee=$1 AND id=ANY($2::text[]) ORDER BY array_position($2::text[],id)`,
    [employee,ids])
  if (overlay) {
    for (const {id,title,content} of overlay.parts) if (ids.includes(id)) result.rows.push({id,title,content})
    result.rows.sort((a,b)=>ids.indexOf(a.id)-ids.indexOf(b.id))
  }
  if (result.rows.length !== ids.length) throw Error('知识依据不完整')
  return result.rows
}
