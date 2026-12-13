import {useLayoutEffect, useMemo, useRef, useState} from 'react'
import type {Source} from '../contracts.ts'
import {canonical, nodeKey, relations, type Fact} from '../knowledge/ontology.ts'
import {PolicySummary} from './criteria.tsx'
import {Glyph} from './ui.tsx'

export type Focus = {fact: Fact; side: 'subject'|'object'}

function endpoint({fact,side}: Focus) {
  const relation = relations[fact.relation]
  const kind = side === 'subject' ? relation.from : relation.to
  const id = side === 'subject' ? fact.subjectId : fact.objectId
  const name = fact[side]
  return {kind, name, id, key:nodeKey(kind,name,id)}
}

function Label({point}: {point: Focus}) {
  const {kind,name,id} = endpoint(point)
  return <><small>{kind}</small><strong>{name}</strong>{id && <code>{id}</code>}</>
}

export function Path({fact, visit}: {fact: Fact; visit?: (point: Focus) => void}) {
  function node(side: Focus['side']) {
    const point = {fact,side}
    const {kind,name} = endpoint(point)
    return visit ? <button aria-label={'查看' + kind + '“' + name + '”的关联'} onClick={() => visit(point)}>
      <Label point={point}/>
    </button> : <div><Label point={point}/></div>
  }
  return <>
    <div className="graph-path">
      {node('subject')}
      <span>{relations[fact.relation].label}<Glyph name="right" size={16}/></span>
      {node('object')}
    </div>
    {fact.scope && <p className="graph-scope">适用范围 · {fact.scope}</p>}
    {fact.policy && <PolicySummary policy={fact.policy}/>}
    {!!fact.aliases.length && <p className="caption">主体别名 · {fact.aliases.join('、')}</p>}
    <blockquote>{fact.quote}</blockquote>
  </>
}

type Edge = Focus & {source: Source}
const perPage = 3
const opposite = (side: Focus['side']): Focus['side'] => side === 'subject' ? 'object' : 'subject'

// 按关系和另一端实体合并重复连线，保留每条原文及其版本。只加载当前节点的一跳关系。
function adjacent(center: Focus, sources: Source[]) {
  const scope = canonical(center.fact.scope ?? '')
  const {key} = endpoint(center)
  const groups = {subject:new Map<string,Edge[]>(), object:new Map<string,Edge[]>()}
  for (const source of sources) for (const fact of source.graph?.facts ?? []) {
    if (canonical(fact.scope ?? '') !== scope) continue
    for (const side of ['subject','object'] as const) {
      if (endpoint({fact,side}).key !== key) continue
      const edge = {source,fact,side:opposite(side)}
      const id = fact.relation + '\0' + endpoint(edge).key
      const group = groups[edge.side]
      const entries = group.get(id) ?? []
      entries.push(edge)
      group.set(id,entries)
    }
  }
  return {subject:[...groups.subject.values()],object:[...groups.object.values()]}
}

export function Neighborhood({center,sources,visit,back,manage}: {
  center: Focus; sources: Source[]; visit: (point: Focus) => void; back: () => void; manage: (part: Source) => void
}) {
  const nodes = useMemo(() => adjacent(center,sources),[center,sources])
  const [side, select] = useState(opposite(center.side))
  const [position, move] = useState(() => {
    const index = nodes[side].findIndex(list => list.some(edge => edge.fact === center.fact))
    return {subject:0, object:0, [side]:index}
  })
  const entries = nodes[side][position[side]]
  const [citation, show] = useState(() => entries.findIndex(edge => edge.fact === center.fact))
  const active = entries[citation]
  const title = useRef<HTMLHeadingElement>(null)
  useLayoutEffect(() => { title.current?.focus() },[center])

  function column(direction: Focus['side']) {
    const items = nodes[direction]
    const start = Math.floor(position[direction] / perPage) * perPage
    const label = direction === 'subject' ? '上游' : '下游'
    function pick(index: number) {
      move({...position,[direction]:index})
      select(direction)
      show(0)
    }
    return <div role="group" aria-label={label + '关系'} className="graph-neighbors">
      <span className="caption">{label} · {items.length}</span>
      {!items.length && <p className="muted">暂无{label}</p>}
      {items.slice(start,start+perPage).map((group,i) => {
        const edge = group[0]
        return <button key={start+i} aria-pressed={side === direction && position[direction] === start+i}
          onClick={() => pick(start+i)}>
          <Label point={edge}/>
          <small>{relations[edge.fact.relation].label} · {group.length} 条依据</small>
        </button>
      })}
      {items.length > perPage && <div className="graph-bar">
        <button className="text-btn" disabled={!start} onClick={() => pick(start-perPage)}>上一页</button>
        <button className="text-btn" disabled={start+perPage >= items.length} onClick={() => pick(start+perPage)}>下一页</button>
      </div>}
    </div>
  }

  return <section aria-label="知识关联" className="graph-results graph-neighborhood">
    <div className="graph-bar">
      <h2 ref={title} tabIndex={-1}>知识关联</h2>
      <button className="text-btn" onClick={back}>返回事实列表</button>
    </div>
    <p className="muted">仅展示同一范围的已发布关系，包含全部日期和条件。选择上游或下游节点核对依据。</p>
    <div className="graph-network">
      {column('subject')}
      <Glyph name="right"/>
      <div className="graph-center">
        <Label point={center}/>
        <small>{center.fact.scope ? '范围 · ' + center.fact.scope : '未标注范围'}</small>
      </div>
      <Glyph name="right"/>
      {column('object')}
    </div>
    <div className="graph-card" aria-live="polite">
      <div className="graph-bar">
        <strong>关系依据 · {citation+1} / {entries.length}</strong>
        {entries.length > 1 && <div>
          <button className="text-btn" disabled={!citation} onClick={() => show(citation-1)}>上一条依据</button>
          <button className="text-btn" disabled={citation+1 === entries.length} onClick={() => show(citation+1)}>下一条依据</button>
        </div>}
      </div>
      <Path fact={active.fact}/>
      <button className="text-btn" onClick={() => manage(active.source)}>
        <Glyph name="note" size={15}/>管理标注 · {active.source.title} · 第 {active.source.edition ?? 1} 版
      </button>
      <button className="text-btn graph-action" onClick={() => visit(active)}>
        以“{active.fact[active.side]}”为中心<Glyph name="right" size={15}/>
      </button>
    </div>
  </section>
}
