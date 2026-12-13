import {useEffect, useRef, useState} from 'react'
import * as api from './api.ts'
import {Glyph, IconButton, Modal, Problem, Status} from './ui.tsx'

type Action = 'enable' | 'disable' | 'default' | 'probe'
type Selection = {model: api.ManagedModel; action: Action}
export type ModelFeedback = {id: string; name: string; action: Action; message: string; confirmed: boolean}
export type ModelFeedbackProps = {
  feedback?: ModelFeedback
  remember: (value?: ModelFeedback) => void
}
type Props = ModelFeedbackProps & {syncModels: (panel: api.ModelPanel) => void}
const labels = {enable: '启用模型', disable: '停用模型', default: '设为默认', probe: '测试连接'}
const integer = new Intl.NumberFormat('zh-CN').format
const currency = new Intl.NumberFormat('zh-CN', {style: 'currency', currency: 'CNY', maximumFractionDigits: 4}).format
const percent = new Intl.NumberFormat('zh-CN', {style: 'percent', maximumFractionDigits: 1}).format
const count = (value: number) => integer(value) + ' 次'

const emptyUsage = {
  calls: 0, metered: 0, priced: 0, estimatedCny: 0, probes: 0, failures: 0, inputTokens: 0, outputTokens: 0,
}
type Usage = typeof emptyUsage

function validUsage(usage: Usage) {
  const {calls, metered, priced, estimatedCny, probes, failures, inputTokens, outputTokens} = usage
  return [calls, metered, priced, probes, failures, inputTokens, outputTokens]
    .every(value => Number.isSafeInteger(value) && value >= 0) &&
    priced <= metered && metered <= calls && probes <= calls && failures <= calls &&
    Number.isFinite(estimatedCny) && estimatedCny >= 0 && (priced > 0 || estimatedCny === 0) &&
    (metered > 0 || (inputTokens === 0 && outputTokens === 0))
}

const coverageFilters = ['全部模型', '有用量，未计价', '用量未核实', '统计异常'] as const
type CoverageFilter = typeof coverageFilters[number]

function matchesCoverage(model: Usage, filter: CoverageFilter) {
  if (filter === '全部模型') return true
  if (!validUsage(model)) return filter === '统计异常'
  if (filter === '有用量，未计价') return model.metered > model.priced
  return filter === '用量未核实' && model.calls > model.metered
}

function totalUsage(models: api.ManagedModel[]) {
  const total = {...emptyUsage}
  const keys = Object.keys(total) as (keyof Usage)[]
  for (const model of models) {
    if (!validUsage(model)) return
    for (const key of keys) total[key] += model[key]
  }
  return validUsage(total) ? total : undefined
}

function coverageRate(priced: number, calls: number) {
  if (!calls) return '暂无'
  const ratio = priced / calls
  if (priced > 0 && ratio < 0.001) return '< 0.1%'
  if (priced < calls && ratio > 0.999) return '> 99.9%'
  return percent(ratio)
}

function estimate({calls, priced, estimatedCny}: Usage) {
  if (!calls) return '暂无'
  if (!priced) return '费用未知'
  return estimatedCny > 0 && estimatedCny < 0.0001 ? '< ¥0.0001' : currency(estimatedCny)
}

function Coverage({usage}: {usage?: Usage}) {
  if (!usage) return <p className="model-coverage-warning" role="status">用量统计无法核对，请刷新后查看。</p>
  const {calls, metered, priced, estimatedCny, probes, failures, inputTokens, outputTokens} = usage
  return <div className="model-coverage">
    <dl className="model-metrics">
      <div><dt>总调用</dt><dd>{count(calls)}</dd></div>
      <div><dt>已计价</dt><dd>{count(priced)}</dd>
        <dd className="model-metric-detail">计价覆盖率 {coverageRate(priced, calls)}</dd></div>
      <div><dt>未计价</dt><dd>{count(calls - priced)}</dd></div>
      <div><dt>预估费用</dt><dd>{estimate(usage)}</dd>
        {priced > 0 && <dd className="model-metric-detail">{estimatedCny === 0 ? '已计价部分为零' : '仅含已计价部分'}</dd>}</div>
    </dl>
    {calls > 0 ? <>
      <dl className="model-gaps">
        <div><dt>有用量，未计价</dt><dd>{count(metered - priced)}</dd></div>
        <div><dt>用量未核实</dt><dd>{count(calls - metered)}</dd></div>
      </dl>
      <details className="model-usage-details">
        <summary>调用明细<Glyph name="down" size={14}/></summary>
        <p>失败 {count(failures)} · 连接测试 {count(probes)}。两项可能重叠，均已计入总调用。</p>
        <p>{metered ? `已核实 Token 用量 ${count(metered)} · 输入 ${integer(inputTokens)} · 输出 ${integer(outputTokens)}`
          : '暂无已核实的 Token 用量'}</p>
      </details>
    </> : <p className="model-usage-details">暂无调用记录</p>}
  </div>
}

function Summary({models}: {models: api.ManagedModel[]}) {
  const enabled = models.filter(model => model.enabled).length
  return <section className="model-summary" aria-labelledby="model-summary-title">
    <h2 id="model-summary-title">费用覆盖总览</h2>
    <p className="model-scope">近 30 个 UTC 自然日 · 本组织全部 {integer(models.length)} 个已授权模型（已启用 {integer(enabled)} 个）</p>
    <Coverage usage={totalUsage(models)}/>
    <p className="model-note">用量未核实表示服务商未返回或无法核实用量。未计价部分仍可能收费，实际费用以服务商账单为准。</p>
  </section>
}

function Impact({selection, panel}: {selection: Selection; panel: api.ModelPanel}) {
  const {action, model} = selection
  if (action === 'probe') return <>
    <p className="muted">向该模型发送一条固定的测试问题，检查连接和响应时间。不会发送员工指令、私聊记录或知识库内容。</p>
    <p className="warning">本次测试会调用远程 API，可能产生费用。组织内同一模型每 30 秒可测试一次。</p>
  </>
  if (action === 'enable') return <p className="muted">启用后，本组织的数字员工负责人可以选择此模型。已有的模型绑定保持不变。</p>
  if (action === 'default') return <p className="muted">新建数字员工时将预选此模型。已指定模型的员工保持原设置，跟随默认模型的员工切换后需新建对话。</p>
  return <>
    <p className="muted">使用此模型的数字员工将无法继续回答，正在生成的回复可能中断。恢复使用需要重新启用或由负责人更换模型。</p>
    {panel.defaultModelId === model.id && <p className="muted">停用后本组织将没有默认模型。系统不会自动替换。</p>}
    {!panel.models.some(item => item.enabled && item.id !== model.id) &&
      <p className="warning">这是最后一个可用模型。停用后整个组织的模型问答将暂停。</p>}
  </>
}

// Usage can be incomplete independently of the catalog. Coverage handles it per row.
function readablePanel(panel: api.ModelPanel) {
  if (!panel || typeof panel.version !== 'string' || !/^[^\s\x00-\x1f\x7f]+$/.test(panel.version) ||
      !Array.isArray(panel.models)) return false
  const ids = new Set<string>()
  const names = new Set<string>()
  for (const model of panel.models) {
    if (!model || typeof model.id !== 'string' || !/^[a-z][a-z0-9_-]{0,47}$/.test(model.id) ||
        typeof model.name !== 'string' || !model.name || model.name.trim() !== model.name ||
        model.name.length > 64 || /[\x00-\x1f\x7f]/.test(model.name) ||
        ids.has(model.id) || names.has(model.name) || typeof model.enabled !== 'boolean' ||
        (model.protocol !== 'messages' && model.protocol !== 'chat-completions')) return false
    ids.add(model.id)
    names.add(model.name)
  }
  return panel.defaultModelId === undefined ||
    panel.models.some(model => model.id === panel.defaultModelId && model.enabled)
}

function confirmsChange(before: api.ModelPanel, after: api.ModelPanel, id: string, action: Exclude<Action, 'probe'>) {
  if (!readablePanel(after) || after.version === before.version || after.models.length !== before.models.length) return false
  const rows = new Map(after.models.map(model => [model.id, model]))
  for (const model of before.models) {
    const next = rows.get(model.id)
    const enabled = model.id === id && action !== 'default' ? action === 'enable' : model.enabled
    if (!next || next.name !== model.name || next.protocol !== model.protocol || next.enabled !== enabled) return false
  }
  if (action === 'default') return after.defaultModelId === id
  if (action === 'disable' && before.defaultModelId === id) return after.defaultModelId === undefined
  // Enabling the deployment preference can reveal a previously unavailable default.
  return after.defaultModelId === before.defaultModelId ||
    (action === 'enable' && before.defaultModelId === undefined && after.defaultModelId === id)
}

function connectionTiming({totalMs, firstTextMs}: Awaited<ReturnType<typeof api.probeModel>>) {
  if (!Number.isSafeInteger(totalMs) || totalMs < 0 ||
      (firstTextMs !== undefined && (!Number.isSafeInteger(firstTextMs) || firstTextMs < 0 || firstTextMs > totalMs))) {
    throw new Error('无法核对连接耗时')
  }
  const first = firstTextMs === undefined ? '' : '首段 ' + firstTextMs + ' ms，'
  return first + '总耗时 ' + totalMs + ' ms。'
}

class ModelWaitTimeout extends Error {}

function failure(err: unknown, action: Action) {
  if (err instanceof api.ApiError) {
    switch (err.code) {
      case 'MODEL_CONFLICT': return '模型配置已更新，请重新读取后再操作。'
      case 'PROBE_LIMIT': return '本组织刚刚测试过这个模型，请在 30 秒后再测试。'
      case 'PROBE_USED': return '此测试已受理，可能已计费。请先核对用量，汇总数据不能证明本次测试成功。'
      case 'PROBE_FAILED': return '测试失败，请联系部署管理员检查接口和凭据。'
    }
  }
  const prefix = err instanceof ModelWaitTimeout ? '等待超时。' : ''
  return prefix + (action === 'probe' ? '未能确认测试结果，本次调用可能已计费。请先核对用量，汇总数据不能证明本次测试成功。'
    : '未能确认更改结果。')
}

function denied(err: unknown) {
  return err instanceof api.ApiError && (err.status === 401 || err.status === 403)
}

function PreviousOperation({feedback, remember}: Required<ModelFeedbackProps>) {
  const {name, action, message, confirmed} = feedback
  return <div className={confirmed ? 'access-notice' : 'problem'} role={confirmed ? 'status' : 'alert'}>
    <span>上次操作（{labels[action]}）{name} {message}{confirmed && action !== 'probe' && '。'}当前配置以列表为准。</span>
    <IconButton label="关闭上次操作提示" icon="close" onClick={() => remember()}/>
  </div>
}

export function ModelManager({syncModels, feedback, remember}: Props) {
  const [panel, setPanel] = useState<api.ModelPanel>()
  const [selection, select] = useState<Selection>()
  const [error, setError] = useState<Error>()
  const [busy, setBusy] = useState(false)
  const [justConfirmed, setJustConfirmed] = useState(false)
  const [query, search] = useState('')
  const [filter, setFilter] = useState<CoverageFilter>('全部模型')
  const filterControl = useRef<HTMLSelectElement>(null)
  const [revision, reload] = useState(0)
  const page = useRef<HTMLDivElement>(null)
  // The panel serializes reads and confirmations. Only stop waiting locally.
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  async function waitForModel<T>(request: Promise<T>, timeoutMs = 15_000) {
    const deadline = new Promise<never>((_, reject) => {
      timer.current = setTimeout(() => reject(new ModelWaitTimeout()), timeoutMs)
    })
    const current = timer.current
    try {
      return await Promise.race([request, deadline])
    } finally {
      clearTimeout(current)
    }
  }
  useEffect(() => {
    let active = true
    waitForModel(api.listModels()).then(next => {
      if (!active) return
      if (!readablePanel(next)) {
        setError(new Error('无法核对模型列表，请刷新后查看。'))
        return
      }
      if (feedback && !next.models.some(item => item.id === feedback.id && item.name === feedback.name)) remember()
      setPanel(next)
      if (revision) syncModels(next)
    }, err => {
      if (!active) return
      if (denied(err)) remember()
      setError(new Error(err instanceof ModelWaitTimeout
        ? '读取模型列表等待超时，请重试。' : '无法读取模型列表，请检查权限或网络。'))
    })
    return () => { active = false; clearTimeout(timer.current) }
  }, [revision])

  // Refreshes only read the catalog. A failed probe must never bill a second call.
  function refresh() {
    setPanel(undefined)
    setError(undefined)
    setJustConfirmed(false)
    reload(value => value + 1)
  }
  async function confirm() {
    if (!panel || !selection || busy) return
    const {model, action} = selection
    const target = {id: model.id, name: model.name, action}
    // If access verification unmounts this page, the outstanding request has no known outcome.
    remember({...target, message: failure(undefined, action), confirmed: false})
    function confirmed(message: string) {
      remember({...target, message, confirmed: true})
      setJustConfirmed(true)
    }
    setBusy(true)
    setJustConfirmed(false)
    try {
      if (action === 'probe') {
        // Allow the gateway's 75 s maximum plus transport time.
        const result = await waitForModel(api.probeModel(model.id, panel.version), 90_000)
        if (!page.current) return
        confirmed('连接正常，' + connectionTiming(result))
        setPanel(undefined)
        reload(value => value + 1)
      } else {
        const next = await waitForModel(api.changeModel(model.id, action, panel.version))
        if (!page.current) return
        if (!confirmsChange(panel, next, model.id, action)) throw new Error('无法核对模型配置')
        setPanel(next)
        syncModels(next)
        confirmed(action === 'enable' ? '已启用' : action === 'disable' ? '已停用' : '已设为默认模型')
      }
    } catch (err) {
      if (!page.current) return
      setPanel(undefined)
      const message = failure(err, action)
      if (denied(err)) {
        remember()
        setError(new Error('无法核对模型管理权限，请重新读取列表。'))
        return
      }
      remember({...target, message, confirmed: false})
      setError(new Error(message + (action === 'probe' ? '重试只会刷新列表，不会再次测试。' : '重试只会刷新模型列表。')))
    } finally {
      if (page.current) {
        select(undefined)
        setBusy(false)
      }
    }
  }
  const keyword = query.trim().toLowerCase()
  const list = panel?.models.filter(m => m.name.toLowerCase().includes(keyword) && matchesCoverage(m, filter))
  return <div ref={page} className="model-panel">
    <div className="section-head">
      <h1>模型管理</h1>
      <button className="secondary" disabled={busy || (!error && !panel)} onClick={refresh}>
        <Glyph name="refresh" size={16}/>刷新
      </button>
    </div>
    {feedback && !busy && (justConfirmed
      ? <p className="model-notice" role="status"><Glyph name="check" size={16}/>{feedback.name} {feedback.message}</p>
      : panel && <PreviousOperation feedback={feedback} remember={remember}/>)}
    {error ? <Problem error={error} retry={refresh}/> : !panel ? <Status>正在读取模型列表…</Status>
      : !panel.models.length ? <div className="empty">当前组织还没有获准使用的模型，请联系平台管理员。</div>
      : <>
        <Summary models={panel.models}/>
        <div className="model-filters">
          <div className="model-identity">
            <h2>模型列表</h2>
            <select className="secondary" ref={filterControl} aria-label="按费用覆盖筛选" value={filter}
              onChange={event => setFilter(coverageFilters[event.currentTarget.selectedIndex])}>
              {coverageFilters.map(label => <option key={label}>{label}</option>)}
            </select>
            {(keyword || filter !== '全部模型') && <button className="text-btn" onClick={() => {
              search('')
              setFilter('全部模型')
              filterControl.current?.focus()
            }}>显示全部模型</button>}
          </div>
          {(keyword || filter !== '全部模型') && <p className="caption" role="status">显示 {integer(list?.length ?? 0)} 个匹配模型，总览仍包含全部 {integer(panel.models.length)} 个已授权模型。</p>}
          <label className="search"><Glyph name="search" size={16}/>
            <input type="search" aria-label="搜索模型" placeholder="搜索模型名称" value={query}
              onChange={event => search(event.target.value)}/>
          </label>
        </div>
        {!list?.length && <div className="empty">{keyword ? '未找到匹配的模型' : `没有符合“${filter}”的模型`}</div>}
        {list?.map(model => {
          const isDefault = model.id === panel.defaultModelId
          const choose = (action: Action) => select({model, action})
          return <article key={model.id} className="model-row" aria-label={model.name}>
            <div className="model-identity">
              <h3>{model.name}</h3>
              <span className={model.enabled ? 'mode online' : 'mode'}>{model.enabled ? '已启用' : '未启用'}</span>
              {isDefault && <span className="model-default">默认</span>}
              <span className="caption">{model.protocol === 'messages' ? 'Messages' : 'Chat Completions'}</span>
            </div>
            <div className="model-actions">
              {model.enabled ? <>
                <button className="text-btn" onClick={() => choose('probe')}>测试连接</button>
                {!isDefault && <button className="text-btn" onClick={() => choose('default')}>设为默认</button>}
                <button className="text-btn remove" onClick={() => choose('disable')}>停用</button>
              </> : <button className="secondary" onClick={() => choose('enable')}>启用模型</button>}
            </div>
            <Coverage usage={validUsage(model) ? model : undefined}/>
          </article>
        })}
      </>}
    {selection && panel && <Modal title={labels[selection.action]} close={() => select(undefined)} busy={busy}>
      <strong>{selection.model.name}</strong>
      <Impact selection={selection} panel={panel}/>
      <div className="modal-foot">
        <button className="secondary" onClick={() => select(undefined)}>取消</button>
        <button className={selection.action === 'disable' ? 'danger' : 'primary'} onClick={confirm}>
          {busy ? '正在处理…' : selection.action === 'probe' ? '确认测试' : selection.action === 'default' ? '确认设为默认'
            : selection.action === 'disable' ? '确认停用' : '确认启用'}
        </button>
      </div>
    </Modal>}
  </div>
}
