import { isDeepStrictEqual } from 'node:util'
import { validateGraph, type Graph } from '../knowledge/ontology.ts'
import { createHash, randomUUID } from 'node:crypto'
import type { Source } from '../contracts.ts'
import { field, Problem } from './validation.ts'

// 只按同一员工下仍生效的导入去重。摘要不作来源 ID，撤回再导入必须使用全新的 ID。
export function documentParts(title: string, sections: string[]) {
  return assemble(title,sections,106)
}

function assemble(title:string, sections:string[], maximum:number) {
  const name = field(title, '文档标题', maximum)
  if (!Array.isArray(sections) || sections.length < 1 || sections.length > 24) {
    throw new Problem(400, 'INVALID_INPUT', '文档需要 1 到 24 个段落。')
  }
  let length = 0
  const bodies = Array.from(sections, content => {
    // 保存与预览一致的段落，不删掉跨段的换行或缩进。
    field(content, '文档段落', 12000)
    if (content.length > 12000 || (length += content.length) > 120000) {
      throw new Problem(400, 'INVALID_INPUT', '文档正文或段落超过长度限制。')
    }
    return content
  })
  const hash = createHash('sha256').update(JSON.stringify([name, bodies])).digest('hex')
  const first = randomUUID()
  const parts: Source[] = bodies.map((content, i) => ({
    id: i ? randomUUID() : first, content,
    title: bodies.length > 1 ? name + ' · ' + (i + 1) + '/' + bodies.length : name,
    ...(bodies.length > 1 && { documentId: first }),
  }))
  return { hash, parts }
}

export type SourceRow = Pick<Source, 'id' | 'title' | 'content'> & {
  documentId: string | null
  edition?: number
  revisedAt?: string | null
  supersedes?: string | null
  graph?: Graph | string | null
  previousGraph?: Graph | string | null
  graphRevision?: boolean | number
  importHash?: string | null
}

export function sourceView({ id, title, content, documentId, edition, revisedAt, graph, previousGraph }: SourceRow): Source {
  const annotation: Graph | undefined = typeof graph === 'string' ? JSON.parse(graph) : graph ?? undefined
  const prior = typeof previousGraph === 'string' ? JSON.parse(previousGraph) : previousGraph
  return { id, title, content, ...(prior && {previousGraph:prior}), ...(annotation && {graph: annotation}), ...(documentId && { documentId }),
    ...(edition && edition > 1 && revisedAt ? { edition, revisedAt } : {}) }
}

// 版本锚点是旧文档首段的不可变 ID。标题相同也不等于同一份文档。
export type RevisionInput = string[] | {content: string}

export function revisionParts(title: string, input: RevisionInput) {
  // 只有文件路由的服务端解析结果才代表一份完整文档。手工编辑不能截掉未提交的段落。
  const sections = Array.isArray(input) ? input : [input?.content]
  return {...assemble(title, sections, sections.length === 1 ? 120 : 106), manual: !Array.isArray(input), graphRevision:false}
}

function stale(): never {
  throw new Problem(409, 'KNOWLEDGE_CHANGED', '原资料已换版或撤回，请重新读取知识库并核对最新版本。')
}

// 图谱编辑只使用锁内回读的原文与原段号。重试只认上一版触发的同一次图谱发布。
export function annotationParts(expected: string, rows: SourceRow[], input: unknown) {
  const root = rows[0]
  if (!root || root.documentId && root.documentId !== root.id ||
    root.id !== expected && (root.supersedes !== expected || !root.graphRevision)) stale()
  let graphs: (Graph | undefined)[]
  try { graphs = validateGraph(input, rows) }
  catch (error) {
    if (root.id !== expected) stale()
    throw new Problem(400, 'INVALID_GRAPH', error instanceof Error ? error.message : '请核对图谱。')
  }
  const title = root.documentId ? root.title.replace(/ · 1\/\d+$/, '') : root.title
  const {parts} = assemble(title, rows.map(row => row.content), rows.length > 1 ? 106 : 120)
  // 同一原文只保留直接前一版的标注，供负责人核对后重新发布。清空、换正文和撤回均清除副本。
  const keepPrevious = graphs.some(Boolean)
  parts.forEach((part,i) => {
    if (graphs[i]) part.graph = graphs[i]
    const prior = sourceView(rows[i]).graph
    if (keepPrevious && prior) part.previousGraph = prior
  })
  return {parts, manual:false, graphRevision:true, hash:root.importHash ?? null}
}

// 锁内比对旧版本、重复提交和目标冲突。同一正文可以重新核对前一版标注，不保留失效正文。
export function planRevision(expected: string, current: SourceRow[], duplicate: string | undefined,
  next: ReturnType<typeof revisionParts> | ReturnType<typeof annotationParts>) {
  const root = current[0]
  const same = current.length === next.parts.length && current.every((row,i) =>
    row.title === next.parts[i].title && row.content === next.parts[i].content &&
    (!next.graphRevision || isDeepStrictEqual(sourceView(row).graph, next.parts[i].graph)))
  if (!root || root.documentId && root.documentId !== root.id ||
      (root.id !== expected && !(root.supersedes === expected && same && !!root.graphRevision === next.graphRevision))) stale()
  if (next.manual && (root.documentId || current.length !== 1)) {
    throw new Problem(409, 'WHOLE_DOCUMENT_REQUIRED', '多段资料须上传完整文件进行换版，不能直接编辑单段。')
  }
  if (same) return {write:false as const, parts:current.map(sourceView)}
  if (duplicate && duplicate !== expected)
    throw new Problem(409, 'KNOWLEDGE_EXISTS', '已有相同标题和内容的文档。原资料未变更，请先核对两份文档。')
  const edition = (root.edition ?? 1) + 1
  const revisedAt = new Date().toISOString()
  return {write:true as const, parts:next.parts.map(part => ({...part, edition, revisedAt})), edition, revisedAt}
}
