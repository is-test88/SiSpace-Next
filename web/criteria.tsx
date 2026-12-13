import {useId, useMemo, useState} from 'react'
import {relations, scopeChoiceLimit, type Fact} from '../knowledge/ontology.ts'
import {canonical, effectiveDate, isDate, withChoice, type Choice, type Policy} from '../knowledge/policy.ts'
import {Glyph, Modal} from './ui.tsx'

// 试查和咨询都只提供本次返回的候选。条件写回问题后，下一次查询仍须重新校验。
export function Choices({scopes, choice, select}: {
  scopes?: string[]; choice?: Choice; select: (value: string) => void
}) {
  const values = choice?.values ?? scopes
  if (!values?.length || values.length > scopeChoiceLimit) return null
  return <div className="graph-choices" role="group" aria-label={'选择' + (choice?.field ?? '适用范围')}>
    {values.map(value => <button key={value} type="button" className="secondary"
      onClick={() => select(value)}>{value}</button>)}
  </div>
}

export function QuestionDate({question, disabled, apply}: {
  question: string; disabled?: boolean; apply: (value: string) => void
}) {
  const [open, show] = useState(false)
  const [date, setDate] = useState('')
  const valid = isDate(date)
  function confirm() {
    if (!valid || disabled) return
    show(false)
    apply(withChoice(question, '日期', date))
  }
  return <>
    <button type="button" className="text-btn query-date" disabled={disabled} aria-haspopup="dialog"
      aria-label="适用日期" title="适用日期" onClick={() => {
        const prior = effectiveDate(question)
        setDate(isDate(prior) ? prior : '')
        show(true)
      }}><Glyph name="clock" size={16}/><span>适用日期</span></button>
    {open && !disabled && <Modal title="适用日期" close={() => show(false)} busy={false}>
      <label className="field">查询日期
        <input type="date" value={date} max="9999-12-31" onChange={event => setDate(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault()
              confirm()
            }
          }}/>
      </label>
      <p className="muted">未指定日期时按北京时间今天查询。填入日期后会保留原问题和其他条件。</p>
      <div className="modal-foot">
        <button type="button" className="secondary" onClick={() => show(false)}>取消</button>
        <button type="button" className="primary" disabled={!valid} onClick={confirm}>填入日期</button>
      </div>
    </Modal>}
  </>
}

export function PolicySummary({policy}: {policy: Policy}) {
  const {from,until,region,company,people,slot,priority} = policy
  return <div className="policy-summary">
    {(from || until) && <span>{from && until ? from + ' 至 ' + until : from ? from + ' 起' : '截至 ' + until}</span>}
    {region && <span>地区 · {region}</span>}
    {company && <span>法人主体 · {company}</span>}
    {people && <span>人员类别 · {people}</span>}
    {slot && <span>互斥组 · {slot} · 优先级 {priority ?? 0}</span>}
  </div>
}

export function PolicyFields({policy, change}: {policy?: Policy; change: (policy?: Policy) => void}) {
  function update(key: keyof Policy, value?: string | number) {
    const next = {...policy, [key]:value}
    if (value === '' || value === undefined) delete next[key]
    change(Object.keys(next).length ? next : undefined)
  }
  return <details className="graph-settings">
    <summary><strong>生效日期与适用条件</strong><span className="caption">本段共用</span><Glyph name="down"/></summary>
    <div className="graph-fields">
      <label className="field">生效日期
        <input type="date" value={policy?.from ?? ''} onChange={e => update('from',e.target.value)}/>
      </label>
      <label className="field">截止日期
        <input type="date" value={policy?.until ?? ''} onChange={e => update('until',e.target.value)}/>
      </label>
    </div>
    <p className="caption">生效日和截止日均包含在内。可只填一端。以下三项按本段原文逐字填写，每项 2 至 40 个字。</p>
    <div className="graph-fields restrictions">
      <label className="field">地区
        <input maxLength={40} value={policy?.region ?? ''} placeholder="如北京" onChange={e => update('region',e.target.value)}/>
      </label>
      <label className="field">法人主体
        <input maxLength={40} value={policy?.company ?? ''} placeholder="如星桥科技" onChange={e => update('company',e.target.value)}/>
      </label>
      <label className="field">人员类别
        <input maxLength={40} value={policy?.people ?? ''} placeholder="如正式员工" onChange={e => update('people',e.target.value)}/>
      </label>
    </div>
    <div className="graph-fields">
      <label className="field">互斥规则组
        <input maxLength={48} value={policy?.slot ?? ''} placeholder="如 travel-docs" onChange={e => update('slot',e.target.value)}/>
      </label>
      <label className="field">优先级
        <input type="number" min={0} max={99} step={1} placeholder="默认 0" value={policy?.priority ?? ''}
          onChange={e => update('priority',e.target.value ? e.target.valueAsNumber : undefined)}/>
      </label>
    </div>
    <p className="caption">仅将互斥规则放入同组。组名以小写字母开头，限 2 至 48 位小写字母、数字、下划线或连字符。组内优先级为 0 至 99 的整数，数字越大越优先。</p>
    {policy && <button className="text-btn remove" type="button" onClick={() => change()}>清除本段日期与条件</button>}
  </details>
}

// 只在当前员工的同范围、同类型实体中查找可复用的标识。名称仅用于核对。
function EntityId({label, kind, scope, facts, value, change}: {
  label: string; kind: string; scope?: string; facts: Fact[]; value?: string; change: (id: string) => void
}) {
  const list = useId()
  const current = canonical(scope ?? '')
  const names = useMemo(() => {
    const result = new Map<string,string>()
    for (const fact of facts) {
      if (canonical(fact.scope ?? '') !== current) continue
      const {from,to} = relations[fact.relation]
      if (from === kind && fact.subjectId) result.set(fact.subjectId, fact.subject)
      if (to === kind && fact.objectId) result.set(fact.objectId, fact.object)
    }
    return result
  }, [facts,current,kind])
  const options = useMemo(() => Array.from(names,([id,name]) =>
    <option key={id} value={id} label={name}/>), [names])
  return <div>
    <label className="field">{label} · {kind}
      <input list={list} maxLength={48} value={value ?? ''} autoCapitalize="none" autoComplete="off"
        placeholder={names.size ? '选择现有或输入新标识' : '如 travel-policy'} onChange={e => change(e.target.value)}/>
    </label>
    <datalist id={list}>{options}</datalist>
    {value && names.has(value) && <p className="caption">已有关联 · {names.get(value)}</p>}
  </div>
}

export function EntityFields({fact, facts, change}: {
  fact: Fact; facts: Fact[]; change: (changes: Partial<Fact>) => void
}) {
  const {from,to} = relations[fact.relation]
  return <details className="graph-settings">
    <summary><strong>实体标识</strong><span className="caption">仅本条事实</span><Glyph name="down"/></summary>
    <p className="caption">同一范围内，类型和标识相同的实体即使名称不同也能相连。只填一端的标识，另一份资料仅用名称就无法连接。</p>
    <div className="graph-fields">
      <EntityId label="主体标识" kind={from} scope={fact.scope} facts={facts} value={fact.subjectId}
        change={subjectId => change({subjectId})}/>
      <EntityId label="客体标识" kind={to} scope={fact.scope} facts={facts} value={fact.objectId}
        change={objectId => change({objectId})}/>
    </div>
    <p className="caption">用 2 至 48 个字符，以小写英文字母开头，可含小写字母、数字、下划线和连字符。</p>
  </details>
}
