import {useLayoutEffect, useRef, useState} from 'react'
import type {Employee, Source} from '../contracts.ts'
import {relations, type Fact} from '../knowledge/ontology.ts'
import {ApiError, needsLogin, proposeGraph, type Session} from './api.ts'
import {Glyph, reason} from './ui.tsx'

export type Extraction = {sourceId:string; requestId:string; time:string}
export type ProposalSession = {
  facts: Map<string,Fact[]>
  outstanding: Extraction[]
  start: (entry: Extraction) => void
  finish: (id:string) => void
  revoke: () => void
}

export function lostAccess(error: unknown) {
  return needsLogin(error) || error instanceof ApiError &&
    (error.status === 401 || error.status === 403 || ['FORBIDDEN','NOT_FOUND'].includes(error.code))
}

type Props = {
  employee: Employee
  source: Source
  mode: Session['mode']
  fill: (fact: Fact) => void
  cache: ProposalSession
}

// 父级以不可变段落 ID 为 key。只在当前编辑器内复用候选，关闭窗口或切换员工就丢弃。
export function Proposals({employee,source,mode,fill,cache}: Props) {
  const remote = mode === 'dsh'
  const uncertain = remote && cache.outstanding.some(entry => entry.sourceId === source.id)
  const [consent,check] = useState<'first' | 'another' | null>(null)
  const choice = uncertain ? 'another' : 'first'
  const confirmed = consent === choice
  const [facts,setFacts] = useState(() => cache.facts.get(source.id))
  const [error,fail] = useState('')
  const [busy,wait] = useState(false)
  const active = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => active.current?.abort(),[])

  async function extract() {
    if (active.current || remote && !confirmed) return
    const controller = new AbortController()
    active.current = controller
    wait(true)
    fail('')
    check(null)
    let requestId = ''
    try {
      requestId = crypto.randomUUID()
      if (remote) cache.start({sourceId:source.id,requestId,time:new Date().toLocaleString()})
      const result = await proposeGraph(employee.id,source.id,mode,requestId,controller.signal)
      if (controller.signal.aborted) return
      if (remote) cache.finish(requestId)
      cache.facts.set(source.id,result)
      setFacts(result)
    } catch (error) {
      if (controller.signal.aborted) return
      if (lostAccess(error)) return cache.revoke()
      if (!requestId) return fail('无法生成请求编号，未发送。请手工标注。')
      // 只有明确在调用前拒绝的请求才可移除。切段中断、未知错误均留下原编号。
      if (remote && error instanceof ApiError && ['INVALID_REQUEST','PROPOSAL_LIMIT'].includes(error.code)) {
        cache.finish(requestId)
      } else if (remote && !(error instanceof ApiError)) return
      fail(reason(error))
    } finally {
      active.current = null
      if (!controller.signal.aborted) wait(false)
    }
  }

  return <section className="graph-card" aria-label="候选事实">
    {facts ? <>
      <p role="status" className="caption">{remote ? 'AI 提取' : '规则匹配，未调用模型'} · {facts.length
        ? '请逐条核对原句、别名和适用条件，填入草稿后再确认。'
        : '没有找到可用的候选，请手工标注。'}</p>
      {facts.map((fact,i) => <div key={i}>
        <blockquote>{fact.quote}</blockquote>
        <strong>{fact.subject} → {relations[fact.relation].label} → {fact.object}</strong>
        {!!fact.aliases.length && <p className="caption">主体别名 · {fact.aliases.join('、')}</p>}
        <button type="button" className="text-btn" onClick={() => fill(fact)}><Glyph name="edit" size={15}/>填入草稿</button>
      </div>)}
    </> : <>
      {remote ? <>
        <p className="caption">将本段原文发给{employee.name}当前使用的模型，调用一次，最多提取 6 条。只生成草稿，不写入会话。</p>
        {!busy && <>
          {uncertain && <p className="warning" role="alert">本段提取结果未明，可能已产生费用。请先核对用量，系统不会自动重试。可直接在下方手工标注。</p>}
          <label className="revision-check" key={choice}><input type="checkbox" checked={confirmed}
            onChange={e => check(e.target.checked ? choice : null)}/>
            {uncertain ? '我选择另开新请求，再次发送本段原文并接受可能重复计费的风险' : '我确认发送本段原文并接受可能产生的费用'}
          </label>
        </>}
      </> : <p className="caption">离线演示仅匹配本段的关系词，不调用模型。</p>}
      <button type="button" className="secondary" disabled={busy || remote && !confirmed} onClick={extract}>
        <Glyph name="search" size={16}/>{busy ? '正在提取…' : uncertain && confirmed ? '另开请求提取候选' : remote ? 'AI 提取候选' : '查找候选'}
      </button>
      {busy && remote && <p className="caption" role="status">关闭或切换段落将停止接收，已发出的请求仍可能计费。</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
    </>}
  </section>
}
