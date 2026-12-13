import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Source } from '../contracts.ts'

const baseURL = 'https://api.siliconflow.cn/v1'
const embedding = 'BAAI/bge-m3'
const rerank = 'BAAI/bge-reranker-v2-m3'

function read(path: string, optional = false) {
  const file = lstatSync(path, {throwIfNoEntry:false})
  if (!file && optional) return
  if (!file?.isFile() || file.nlink !== 1 || realpathSync(path) !== path ||
      file.uid !== process.getuid?.() || file.mode & 0o077 || file.size > 8192) throw Error()
  return readFileSync(path,'utf8')
}

export function lanRetrieval(databaseFile: string, tenant: (organization:string)=>string) {
  try {
    const folder = dirname(databaseFile)
    const raw = read(join(folder,'retrieval.json'),true)
    if (raw === undefined) return
    const config = JSON.parse(raw)
    if (typeof config.organization !== 'string' || !/^[a-z0-9_-]{1,48}$/.test(config.organization) ||
        config.baseURL !== baseURL ||
        config.keyFile !== join(folder,'retrieval.key') ||
        config.embedding.model !== embedding || config.embedding.timeoutMs !== 30000 ||
        config.rerank.model !== rerank || config.rerank.timeoutMs !== 10000 ||
        Object.keys(config).length !== 5 || Object.keys(config.embedding).length !== 2 ||
        Object.keys(config.rerank).length !== 2) throw Error()
    const key = read(config.keyFile)?.replace(/\r?\n$/, '')
    if (!key || !/^[!-~]+$/.test(key)) throw Error()
    return {tenantId:tenant(config.organization), rank:ranker(key)}
  } catch {
    throw Error('局域网检索配置或凭据无效，请检查同目录文件及权限。')
  }
}
export type Retrieval = NonNullable<ReturnType<typeof lanRetrieval>>

async function post(key:string, path:'/embeddings'|'/rerank', body:unknown, signal:AbortSignal) {
  const response = await fetch(baseURL+path, {
    method:'POST', redirect:'error', signal,
    headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'}, body:JSON.stringify(body)
  })
  if (response.status !== 200 || !response.body || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel()
    throw Error()
  }
  const chunks:Buffer[] = []
  let bytes = 0
  for await (const chunk of response.body) {
    bytes += chunk.length
    if (bytes > 1024*1024) throw Error()
    chunks.push(Buffer.from(chunk))
  }
  return JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(chunks)))
}

function indexed<T>(rows:unknown, size:number, parse:(row:Record<string,unknown>)=>T):T[] {
  if (!Array.isArray(rows) || rows.length !== size) throw Error()
  const result:T[] = []
  for (const row of rows) {
    const i = row.index
    if (!Number.isInteger(i) || i<0 || i>=size || Object.hasOwn(result,i)) throw Error()
    result[i] = parse(row)
  }
  return result
}

function unit({embedding:v}:Record<string,unknown>):number[] {
  if (!Array.isArray(v) || v.length!==1024 || !v.every(Number.isFinite)) throw Error()
  const norm = Math.hypot(...v)
  if (!norm || !Number.isFinite(norm)) throw Error()
  return v.map(x=>x/norm)
}

function ranker(key:string) {
  return async (query:string, pool:Source[], authorize:()=>Promise<void>, signal:AbortSignal) => {
    const input = [query,...pool.map(s=>s.content)]
    await authorize()
    let shortlist:Source[]
    try {
      const data = await post(key,'/embeddings',{model:embedding,input},
        AbortSignal.any([signal,AbortSignal.timeout(30000)]))
      if (data.model !== undefined && data.model !== embedding) throw Error()
      const [q,...docs] = indexed(data.data,input.length,unit)
      shortlist = docs.map((v,i)=>{
        return {source:pool[i], score:v.reduce((sum,x,j)=>sum+x*q[j],0)}
      }).sort((a,b)=>b.score-a.score).slice(0,6).map(x=>x.source)
    } catch { return }
    await authorize()
    try {
      const data = await post(key,'/rerank',{model:rerank,query,documents:shortlist.map(s=>s.content),
        top_n:shortlist.length,return_documents:false},AbortSignal.any([signal,AbortSignal.timeout(10000)]))
      if (data.model !== undefined && data.model !== rerank) throw Error()
      const scores = indexed(data.results,shortlist.length,({relevance_score:score})=>{
        if (typeof score !== 'number' || !Number.isFinite(score) || score<0 || score>1) throw Error()
        return score
      })
      return shortlist.map((source,i)=>({source,score:scores[i]}))
        .sort((a,b)=>b.score-a.score).slice(0,3).map(x=>x.source)
    } catch { return }
  }
}
