import {Fragment, useId, useLayoutEffect, useMemo, useRef, useState} from 'react'
import type {Employee, MaterialVersion, Source} from '../contracts.ts'
import {graphResult, relations, scopeChoiceLimit, validateGraph, withChoice, withScope, type Fact} from '../knowledge/ontology.ts'
import {effectiveDate} from '../knowledge/policy.ts'
import {inspectKnowledge} from '../knowledge/quality.ts'
import {ApiError, saveGraph, type Session} from './api.ts'
import {Choices, EntityFields, PolicyFields, PolicySummary, QuestionDate} from './criteria.tsx'
import {Neighborhood, Path, type Focus} from './neighborhood.tsx'
import {Proposals, lostAccess, type Extraction, type ProposalSession} from './proposals.tsx'
import {sourceTitle} from './import.tsx'
import {Glyph, Modal, reason} from './ui.tsx'

type Annotation = Fact & {part: number}
type Props = {base:MaterialVersion; current:Source[]; employee: Employee; mode: Session['mode']; parts: Source[]; sources: Source[]; done: () => void; close: () => void}

const checks = [
  ['conflict','同级冲突','同组规则的有效期和适用条件有交集，客体不同。请核对两份原文及优先级。每条冲突事实至少展示一次。'],
  ['unlinked','缺少后续关系','同范围内未找到以此类型和标识为主体的事实。若需继续查询，请核对两端标识或补充后续关系。'],
  ['expired','已过期','核对是否已补充接替的规则。保留旧原文便于按历史日期查询。'],
  ['future','未生效','请核对生效日期。可在证据链试查中选择该日验证。'],
] as const

function KnowledgeReview({sources, byId, manage}: {
  sources: Source[]; byId: Map<string,Source>; manage: (part: Source) => void
}) {
  const date = effectiveDate('')
  const issues = useMemo(() => inspectKnowledge(sources,date),[sources,date])
  const [show, expand] = useState<Record<string,number>>({})
  return <section className="graph-results" aria-label="知识体检结果">
    <p className="muted">仅核对当前员工已发布的事实。按北京时间 {date} 标记日期状态，冲突检查覆盖全部有效期。结果仅供核对，不会修改资料。</p>
    {checks.map(([key,label,hint]) => {
      const rows = issues[key]
      const limit = show[key] ?? 4
      return <details className="graph-settings" key={key}>
        <summary><strong>{label}</strong><span className="caption">{rows.length} {key === 'conflict' ? '组示例' : '条'}</span><Glyph name="down"/></summary>
        <p className="muted">{rows.length ? hint : '本次未发现此类情况。'}</p>
        {rows.slice(0,limit).map(({row,other},i) =>
          <div key={i} className="graph-card">
            {(other ? [row,other] : [row]).map(({sourceId,fact},j) => {
              const source = byId.get(sourceId)!
              return <Fragment key={j}>
                <button className="text-btn" onClick={() => manage(source)}>
                  <Glyph name="note" size={15}/>核对 {source.title} · 第 {source.edition ?? 1} 版
                </button>
                <Path fact={fact}/>
              </Fragment>
            })}
          </div>)}
        {rows.length > limit && <button className="text-btn" onClick={() => expand({...show,[key]:limit+4})}>查看更多{label}</button>}
      </details>
    })}
  </section>
}

// 与咨询检索共用本体、名称匹配和路径约束。试查只使用本次加载的员工知识。
export function GraphBrowser({sources, annotate}: {sources: Source[]; annotate: (id: string) => void}) {
  const [panel, setPanel] = useState<'browse'|'review'>()
  const [anchor, inspect] = useState<{sources: Source[]; center: Focus; key: number}>()
  const view = anchor?.sources === sources ? anchor : undefined
  function visit(center: Focus) {
    inspect({sources, center, key:(view?.key ?? 0)+1})
  }
  function toggle(next?: typeof panel) {
    inspect(undefined)
    setPanel(next)
  }
  const expanded = panel === 'browse'
  const [question, ask] = useState('')
  const [limit, show] = useState(8)
  const input = useRef<HTMLInputElement>(null)
  const total = sources.reduce((n, s) => n + (s.graph?.facts.length ?? 0), 0)
  const byId = new Map(sources.map(s => [s.id, s]))
  const roots = Map.groupBy(sources, s => s.documentId ?? s.id)
  function manage(part: Source) {
    annotate(roots.get(part.documentId ?? part.id)![0].id)
  }
  const list = expanded && !view
  const searching = !!question.trim()
  const tooLong = question.length > 4000
  const {steps, ambiguous, scopes, choice, reason} = list && searching && !tooLong ? graphResult(question, sources) : {
    steps: list && !searching ? sources.flatMap(s => s.graph?.facts.map(fact => ({sourceId: s.id, fact})) ?? []) : [],
    ambiguous: false,
    scopes: undefined,
    choice: undefined,
    reason: undefined,
  }
  function search(value: string) {
    ask(value)
    show(8)
  }
  function fill(value: string) {
    search(value)
    window.requestAnimationFrame(() => input.current?.focus())
  }
  function status() {
    if (!searching) return '正在浏览全部关系。试查最多沿两条关系查找证据，不调用模型。点击来源管理标注。'
    if (tooLong) return '请缩短问题。含日期和适用条件最多 4000 个字符。'
    if (reason) return reason
    if (choice) return choice.values.length > scopeChoiceLimit
      ? '候选较多，请在问题开头写明【' + choice.field + '：具体名称】。'
      : '请选择' + choice.field + '，再核对对应依据。'
    if (scopes) {
      if (!scopes.length) return '未找到该范围的完整依据。请核对范围和问题，或补充标注。'
      if (scopes.length > scopeChoiceLimit) return '匹配的适用范围较多。请补充具体事项，或在问题开头写明【范围：完整范围名】。'
      return '请选择适用范围，再核对该范围的依据。'
    }
    if (ambiguous) return '涉及的资料较多，请补充具体事项或制度名称。'
    return steps.length ? '找到 ' + steps.length + ' 条相关事实。请核对来源与适用范围。' : '没有匹配的关系，请更换名称或补充标注。'
  }
  return <section className="graph-browser" aria-label="知识图谱">
    <div className="graph-bar">
      <button className="text-btn" aria-expanded={expanded} onClick={() => toggle(expanded ? undefined : 'browse')}>
        <Glyph name="flow"/>知识图谱<Glyph name="down" size={15}/>
      </button>
      <span className="caption">{total} 条已发布事实</span>
      {!!total && <button className="text-btn" aria-expanded={panel === 'review'}
        onClick={() => toggle(panel === 'review' ? undefined : 'review')}>
        <Glyph name="check" size={16}/>知识体检<Glyph name="down" size={15}/>
      </button>}
    </div>
    {panel === 'review' && <KnowledgeReview sources={sources} byId={byId} manage={manage}/>}
    {view && <Neighborhood key={view.key} center={view.center} sources={sources} visit={visit} manage={manage}
      back={() => {
        inspect(undefined)
        window.requestAnimationFrame(() => input.current?.focus())
      }}/>}
    {list && <div className="graph-results">
      <p className="muted">点击关系两端的节点查看上下游，点击来源核对原文和标注。</p>
      {!total ? <p>在下方资料旁选择“标注事实”，从一句原文开始。</p> : <>
        <div className="graph-query">
          <label className="field">证据链试查
            <input type="search" ref={input} value={question} maxLength={4000} placeholder="输入事项、别名或问题，如“出差报销需要什么材料？”"
              onChange={event => search(event.target.value)}/>
          </label>
          <QuestionDate question={question} apply={fill}/>
        </div>
        <p className={reason && ambiguous ? 'warning' : 'muted'} role="status">{status()}</p>
        <Choices scopes={scopes} choice={choice} select={value => {
          search(choice ? withChoice(question,choice.field,value) : withScope(question,value))
          input.current?.focus()
        }}/>
        {steps.slice(0,limit).map(({sourceId, fact}, i) => {
          const part = byId.get(sourceId)!
          return <div className="graph-card" key={i}>
            <Path fact={fact} visit={visit}/>
            <button className="text-btn" onClick={() => manage(part)}>
              <Glyph name="note" size={15}/>{part.title} · 第 {part.edition ?? 1} 版
            </button>
          </div>
        })}
        {steps.length > limit && <button className="text-btn" onClick={() => show(limit+8)}>查看更多事实</button>}
      </>}
    </div>}
  </section>
}

function annotations(parts: Source[]) {
  return parts.flatMap((source, i) => source.graph?.facts.map(fact => ({...fact, part: i + 1})) ?? [])
}

function fingerprint(items: Annotation[]) {
  return JSON.stringify(items.map(f => [f.part, f.subject, f.subjectId, f.relation, f.object, f.objectId,
    f.aliases, f.quote, f.scope, policyKey(f.policy)]))
}

function policyKey(policy: Fact['policy']) {
  return policy && JSON.stringify([policy.from,policy.until,policy.region,policy.company,policy.people,policy.slot,policy.priority])
}

// 范围和条件整段一起修改。空字段不写进请求，实体标识只作用于当前事实。
function segmentFact(fact: Annotation, scope?: string, policy?: Fact['policy']): Annotation {
  const updated = {...fact}
  if (scope) updated.scope = scope
  else delete updated.scope
  if (policy) updated.policy = policy
  else delete updated.policy
  return updated
}

function FactForm({current, employee, mode, parts, known, facts, initial, proposals, save, cancel}: {
  employee: Employee; mode: Session['mode']; parts: Source[]; known: Fact[]; facts: Annotation[]; initial?: Annotation
  current:Source[]; proposals: ProposalSession
  save: (fact: Annotation) => void; cancel: () => void
}) {
  function settings(part: number) {
    const prior = facts.find(f => f.part === part)
    return {part, scope:prior?.scope, policy:prior?.policy}
  }
  const [draft, edit] = useState<Annotation>(initial ?? {
    ...settings(1), subject:'', relation:'governedBy', object:'', aliases:[], quote:'',
  })
  const scopeHint = useId()
  const scope = draft.scope?.trim() || undefined
  const others = facts.filter(f => f !== initial && f.part === draft.part)
  const scopeChanges = others.length && others[0].scope !== scope
  const policyChanges = others.length && policyKey(others[0].policy) !== policyKey(draft.policy)
  const source = parts[draft.part-1]
  const published=current[draft.part-1]
  const blank = !initial && !draft.subject && !draft.object && !draft.quote && !draft.aliases.some(Boolean)
    && !draft.subjectId && !draft.objectId && draft.relation === 'governedBy'
  const [error, fail] = useState('')
  const original = useRef<HTMLTextAreaElement>(null)
  const relation = relations[draft.relation]
  function change(values: Partial<Annotation>) {
    fail('')
    edit({...draft, ...values})
  }
  function extract() {
    const text = original.current!
    const selected = text.value.slice(text.selectionStart, text.selectionEnd)
    if (!selected.trim() || selected.length > 500) return fail('请先在本段原文中选中 1 到 500 个字符。')
    change({quote: selected})
  }
  function accept() {
    try {
      const next = segmentFact(draft,scope,draft.policy)
      if (!next.subjectId) delete next.subjectId
      if (!next.objectId) delete next.objectId
      save({...next, subject: draft.subject.trim(), object: draft.object.trim(),
        aliases: draft.aliases.map(value => value.trim()).filter(Boolean)})
    } catch (error) { fail(reason(error)) }
  }
  return <div className="graph-form">
    <div>
      {parts.length > 1 && <label className="field">证据段落
        <select value={draft.part} onChange={e => {
          const part = Number(e.target.value)
          change({...settings(part), quote:''})
        }}>
          {parts.map((p,i) => <option key={p.id} value={i+1}>第 {i+1} 段</option>)}
        </select>
      </label>}
      <label className="field">本段原文
        <textarea rows={6} key={draft.part} readOnly ref={original} value={source.content}/>
      </label>
      <button className="text-btn" onClick={extract}><Glyph name="copy" size={15}/>引用选中文字</button>
      {blank && published?.content===source.content && <Proposals key={published.id} employee={employee} source={published} mode={mode} cache={proposals}
        fill={({subject,relation,object,quote,aliases}) => change({subject,relation,object,quote,aliases})}/>}
      <label className="field">证据原句
        <textarea rows={3} maxLength={500} value={draft.quote} onChange={e=>change({quote:e.target.value})}
          placeholder="连续引用本段原文，须同时包含主体和客体"/>
      </label>
      <label className="field">适用范围（选填）
        <input maxLength={40} aria-describedby={scopeHint} value={draft.scope ?? ''} onChange={e=>change({scope:e.target.value})}
          placeholder="如北京分公司"/>
      </label>
      <p id={scopeHint} className="caption">从本段逐字填写 2 至 40 个字。同段共用一个范围，跨段只连接范围相同的事实。</p>
      {!!scopeChanges && <p className="warning" role="status">保存到清单时，将同步{scope ? '修改' : '清除'}本段另外 {others.length} 条事实的适用范围。</p>}
    </div>
    <div>
      <label className="field">关系
        <select value={draft.relation} onChange={e => {
          const next = relations[e.target.value]
          change({relation:e.target.value, subjectId:next.from === relation.from ? draft.subjectId : undefined,
            objectId:next.to === relation.to ? draft.objectId : undefined})
        }}>
          {Object.entries(relations).map(([value,r]) =>
            <option key={value} value={value}>{r.label}（{r.from} → {r.to}）</option>)}
        </select>
      </label>
      <label className="field">主体 · {relation.from}
        <input maxLength={80} value={draft.subject} onChange={e => change({subject:e.target.value})}/>
      </label>
      <label className="field">客体 · {relation.to}
        <input maxLength={80} value={draft.object} onChange={e => change({object:e.target.value})}/>
      </label>
      <label className="field">主体别名（选填）
        <textarea rows={2} value={draft.aliases.join('\n')} placeholder="每行一个，最多 5 个，每个 2 至 40 字"
          onChange={e=>change({aliases:e.target.value.split('\n')})}/>
      </label>
    </div>
    <EntityFields fact={draft} facts={known} change={change}/>
    <PolicyFields policy={draft.policy} change={policy => change({policy})}/>
    {draft.policy && <PolicySummary policy={draft.policy}/>}
    {!!policyChanges && <p className="warning" role="status">保存到清单时，将同步{draft.policy ? '修改' : '清除'}本段另外 {others.length} 条事实的日期与适用条件。</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="modal-foot">
      <button className="secondary" onClick={cancel}>取消编辑</button>
      <button className="primary" onClick={accept}>{initial ? '保存到清单' : '加入清单'}</button>
    </div>
  </div>
}

// 在当前员工的已加载资料上临时替换这一份文档。草稿只影响本次试查，不写知识或会话。
function Preview({sources, parts, facts}: {sources: Source[]; parts: Source[]; facts: Annotation[]}) {
  const [text, ask] = useState('')
  const [open, show] = useState(false)
  const draft = useMemo(() => {
    if (!open) return []
    const graphs = validateGraph({version:1,confirmed:true,facts},parts)
    const replaced = new Map(parts.map((part,i)=>[part.id,{...part,graph:graphs[i]}]))
    return sources.map(row=>replaced.get(row.id) ?? row)
  },[open,sources,parts,facts])
  function preview(view: Source[]) {
    const {reason,choice,scopes,ambiguous,steps} = graphResult(text,view)
    if (reason) return <p>{reason}</p>
    if (choice || scopes) return <>
      <p>请核对{choice?.field ?? '范围'}和问题。</p>
      <Choices choice={choice} scopes={scopes} select={value=>ask(choice
        ? withChoice(text,choice.field,value) : withScope(text,value))}/>
    </>
    if (ambiguous) return <p>引用过多，请补充具体事项或制度。</p>
    if (!steps.length) return <p>没有命中图谱依据。</p>
    return <ol>{steps.map(({sourceId,fact},i)=>
      <li key={i}>{fact.subject} → {relations[fact.relation].label} → {fact.object}
        <small> · {view.find(s=>s.id===sourceId)?.title}</small></li>)}</ol>
  }
  return <details className="graph-card" onToggle={e=>show(e.currentTarget.open)}>
    <summary>预览图谱路径</summary>
    {open && <>
      <p className="caption">对照图谱路径。只用当前已加载的资料，不调用模型，也不写入会话。</p>
      <label className="field">验证问题<input value={text} maxLength={4000} onChange={e=>ask(e.target.value)}/></label>
      {!!text.trim() && <div aria-live="polite">
        <section aria-label="已发布路径"><strong>已发布</strong>{preview(sources)}</section>
        <section aria-label="拟发布路径"><strong>本次草稿</strong>{preview(draft)}</section>
      </div>}
    </>}
  </details>
}

export function GraphEditor({current, base, employee, mode, sources, parts, close, done}: Props) {
  const root = parts[0]
  const original = annotations(parts)
  const previous = annotations(parts.map(p=>({...p,graph:p.previousGraph})))
  const [facts, setFacts] = useState(original)
  const [candidates] = useState(() => new Map<string,Fact[]>())
  const [outstanding, track] = useState<Extraction[]>([])
  const proposals: ProposalSession = {
    facts:candidates, outstanding,
    start:entry => track(rows => [...rows,entry]),
    finish:id => track(rows => rows.filter(row => row.requestId !== id)),
    revoke:close,
  }
  const documentId = root.documentId ?? root.id
  const known = useMemo(() => [
    ...facts, ...sources.filter(s => (s.documentId ?? s.id) !== documentId).flatMap(s => s.graph?.facts ?? []),
  ], [facts,sources,documentId])
  const [editing, edit] = useState<number | null>(original.length ? null : 0)
  const [checked, check] = useState(false)
  const [busy, wait] = useState(false)
  const [issue, fail] = useState<unknown>()
  const active = useRef(true)
  useLayoutEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])
  const changed = fingerprint(facts) !== fingerprint(original)
  function stage(next: Annotation[], index: number | null = null) {
    check(false)
    fail(undefined)
    setFacts(next)
    edit(index)
  }
  function validate(next: Annotation[]) {
    validateGraph({version:1, confirmed:true, facts:next}, parts)
  }
  async function publish() {
    if (busy || !checked || !changed || editing !== null) return
    wait(true)
    fail(undefined)
    try {
      validate(facts)
      await saveGraph(employee.id,base,facts)
    } catch (error) {
      if (active.current && lostAccess(error)) return close()
      if (active.current) { wait(false); fail(error) }
      return
    }
    if (active.current) done()
  }
  if (issue instanceof ApiError && issue.code === 'KNOWLEDGE_CHANGED') {
    return <Modal title="原资料已变更" busy={false} close={done}>
      <p role="alert">原资料或标注已变更，请读取最新内容后再核对。</p>
      <div className="modal-foot"><button className="primary" onClick={done}>重新读取知识库</button></div>
    </Modal>
  }
  return <Modal title="标注知识图谱" busy={busy} close={close}>
    <div className="graph-editor">
      <p className="caption">{employee.name} · 第 {root.edition ?? 1} 版</p>
      <strong>{sourceTitle(root)}</strong>
      {!!outstanding.length && <section className="graph-card" aria-label="待核对的提取请求" role="status">
        <strong>尚未收到完整结果 · 关闭或刷新前请留存编号</strong>
        {outstanding.map(row => <p key={row.requestId} className="caption">
          第 {current.findIndex(part => part.id === row.sourceId)+1} 段 · {row.time} · 请求编号 <code>{row.requestId}</code>
        </p>)}
        <p className="caption">请联系管理员，提供员工名、发起时间和编号，核对模型用量与账单。编号仅供辅助定位，可能无法对应账单，也不能证明已扣费。仅本次编辑期间保留。</p>
      </section>}
      {editing !== null && <p className="caption">先选择关系，按原文填写两端的名称。加入清单后需要另行确认发布。</p>}
      {editing !== null ? <FactForm current={current} employee={employee} mode={mode} parts={parts} known={known} facts={facts} proposals={proposals}
        initial={facts[editing]} cancel={() => stage(facts)}
        save={fact => {
          const next = facts.map(f => f.part === fact.part ? segmentFact(f, fact.scope, fact.policy) : f)
          next[editing] = fact
          validate(next)
          stage(next)
        }}/> : <>
        <div className="graph-bar">
          <strong>事实清单 · {facts.length} / 24</strong>
          <button className="text-btn" disabled={facts.length >= 24} onClick={() => stage(facts,facts.length)}>
            <Glyph name="add" size={15}/>新增事实
          </button>
        </div>
        {facts.map((fact,i) => <div className="graph-card" key={i}>
          <Path fact={fact}/>
          <div className="graph-bar">
            <span className="caption">第 {fact.part} 段</span>
            <div>
              <button className="text-btn" onClick={() => stage(facts,i)}>编辑</button>
              <button className="text-btn remove" onClick={() => stage(facts.filter((_,j) => j !== i))}>移除</button>
            </div>
          </div>
        </div>)}
        {!!facts.length && <button className="text-btn remove" onClick={() => stage([])}>清空标注</button>}
        {!changed && !!previous.length && <button className="text-btn" onClick={() => stage(previous)}>
          用上一版标注生成草稿
        </button>}
        {changed && <Preview sources={sources} parts={parts} facts={facts}/>}
        {changed && <button className="text-btn" onClick={() => stage(original)}>撤销本次修改</button>}
        {changed && <>
          <p className="warning">{facts.length ? '先保存为草稿，发布后才会替换原有标注。' : '将清除本资料全部图谱标注，保留正文。'}
            发布后依赖旧版本的历史回答将隐藏。请核对关系方向、适用范围和原句。
            {facts.length ? '重新发布旧标注不会恢复历史回答。' : '清空将同时删除上一版标注。'}</p>
          <label className="revision-check"><input type="checkbox" checked={checked}
            onChange={event => check(event.target.checked)}/>{facts.length ? '我已核对全部事实和原文' : '我确认清除本资料的全部标注'}</label>
        </>}
        {issue !== undefined && <p className="form-error" role="alert">{reason(issue)}</p>}
        <div className="modal-foot">
          <button className="secondary" onClick={close}>取消</button>
          <button className={facts.length || !changed ? 'primary' : 'danger'} disabled={!changed || !checked}
            onClick={publish}>{busy ? '正在提交…' : facts.length || !changed ? '保存标注草稿' : '保存清空草稿'}</button>
        </div>
      </>}
    </div>
  </Modal>
}
