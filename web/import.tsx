import {useLayoutEffect, useRef, useState} from 'react'
import type {Employee, MaterialVersion, Source} from '../contracts.ts'
import {ApiError, importDocument, needsLogin, previewDocument, reviseSource} from './api.ts'
import {Modal, Problem, reason, Status} from './ui.tsx'

export type BatchResult = ('已保存' | '结果待核实' | '未处理' | '未选择' | '保存失败' | '预览失败')[]
export type SingleResult = 'unknown' | 'changed' | 'duplicate'
type Props = {
  singleResult?: SingleResult
  recordSingle?: (result?: SingleResult) => void
  reload?: () => void
  denied?: () => void
  result?: BatchResult
  remember?: (result?: BatchResult) => void
  employee: Employee; close: () => void; done: () => void; replace?: Source[]; base?:MaterialVersion; titles?: string[]
}
type Preview = {filename: string; base64: string; sections: string[]}

export function sourceTitle(item: Source) {
  return item.documentId ? item.title.replace(/ · \d+\/\d+$/, '') : item.title
}

export function encode(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new window.FileReader()
    reader.onerror = () => reject(new Error('文件读取失败，请重新选择。'))
    reader.onload = () => resolve(String(reader.result).split(',').at(-1)!)
    reader.readAsDataURL(file)
  })
}

// Do not carry a file selection to a different owner or an expired session.
export function ImportDocument(props: Props) {
  // Read only on remount. A live batch keeps its own file selection and progress.
  const [result] = useState(props.result)
  if (result) return <Modal title="导入结果" busy={false} close={props.close}>
    <div className="document-import">
      <p role="status">已重新核对权限。按原文件顺序显示保存结果，草稿尚未发布。</p>
      <ol style={{listStyle: 'none', padding: 0}}>{result.map((state, i) => <li key={i}>第 {i + 1} 份 · {state}</li>)}</ol>
      {result.includes('结果待核实') && <p>结果待核实的文件可能已保存，请先回知识库核对草稿，勿重复导入。</p>}
      {result.includes('未处理') && <p>未处理的文件不会自动继续。核对后请重新选择。</p>}
      <button className="primary" onClick={props.close}>返回知识库核对草稿</button>
    </div>
  </Modal>
  return <Form key={props.employee.id + ':' + (props.replace?.[0].id ?? '')} {...props}/>
}

function accessDenied(error: unknown) {
  return needsLogin(error) || error instanceof ApiError && [401, 403, 404].includes(error.status ?? 0)
}

function Form({employee, close, done, replace, base, titles, remember, singleResult, recordSingle, reload = close, denied}: Props) {
  // Only a remount after reauthorization inherits the in-flight marker.
  const [outcome, finish] = useState<SingleResult | 'denied' | undefined>(singleResult)
  function refuse() {
    finish('denied')
    denied?.()
  }
  const [batch, setBatch] = useState<File[]>()
  const root = replace?.[0]
  const original = root ? sourceTitle(root) : ''
  const [manual, setManual] = useState(replace?.length === 1)
  const [content, setContent] = useState(root?.content ?? '')
  const [checked, check] = useState(false)
  const latest = useRef(0)
  const sending = useRef(false)
  const [pending, setPending] = useState(false)
  const [busy, setBusy] = useState(false)
  const [preview, setPreview] = useState<Preview>()
  const [index, setIndex] = useState(0)
  const [title, setTitle] = useState(original)
  const [issue, setIssue] = useState<{error: unknown; retry?: File}>()
  useLayoutEffect(() => () => { latest.current++ }, [])

  async function choose(file?: File) {
    if (sending.current) return
    const version = ++latest.current
    check(false)
    setPreview(undefined)
    setIssue(undefined)
    setPending(false)
    setIndex(0)
    if (!file) return
    if (!file.size || file.size > 2 * 1024 * 1024 || !/\.(?:txt|md|markdown|csv|docx)$/i.test(file.name)) {
      setIssue({error: new Error('请选择不超过 2 MiB 的非空 TXT、Markdown、CSV 或 DOCX 文件。')})
      return
    }
    setPending(true)
    try {
      const base64 = await bounded(encode(file))
      if (version !== latest.current) return
      const result = await bounded(previewDocument(employee.id, file.name, base64))
      if (version !== latest.current) return
      if (typeof result.title !== 'string' || !Array.isArray(result.sections) || !result.sections.length ||
        !result.sections.every(part => typeof part === 'string' && part.trim())) throw new Error('预览不完整，请重新提取正文。')
      setPreview({filename: file.name, base64, sections: result.sections})
      setTitle(original || result.title)
    } catch (error) {
      if (version !== latest.current) return
      if (accessDenied(error)) return refuse()
      setIssue({error, retry: file})
    } finally {
      if (version === latest.current) setPending(false)
    }
  }

  const maximum = manual || root && preview?.sections.length === 1 ? 120 : 106
  const sections = manual ? [content] : preview?.sections
  const same = replace && title.trim() === original && sections?.length === replace.length &&
    replace.every((item, index) => item.content === sections[index])
  const enabled = !outcome && !busy && title.trim() && title.length <= maximum &&
    (!root || base && checked && !same) && (manual ? content.trim() : preview)

  async function confirm() {
    if (!enabled || sending.current) return
    const version = latest.current
    sending.current = true
    setIssue(undefined)
    setBusy(true)
    recordSingle?.('unknown')
    try {
      const receipt = await bounded(manual && root && base
        ? reviseSource(employee.id, base, title.trim(), content)
        : importDocument(employee.id, preview!.filename, preview!.base64, title.trim(), base))
      if (version !== latest.current) return
      const next = receipt.base
      if (receipt.state !== 'draft' || typeof next?.id !== 'string' || !next.id.trim() ||
        next.generation !== (base?.generation ?? 0) || next.revision !== (base?.revision ?? 0) + 1 ||
        (base && next.id !== base.id)) return finish('unknown')
    } catch (error) {
      if (version !== latest.current) return
      if (accessDenied(error)) return refuse()
      if (error instanceof ApiError && error.status === 409 &&
        (error.code === 'KNOWLEDGE_CHANGED' || error.code === 'KNOWLEDGE_EXISTS')) {
        const conflict = error.code === 'KNOWLEDGE_CHANGED' ? 'changed' : 'duplicate'
        recordSingle?.(conflict)
        return finish(conflict)
      }
      if (!fileError(error)) return finish('unknown')
      recordSingle?.()
      sending.current = false
      setBusy(false)
      setIssue({error})
      return
    }
    done()
  }

  if (batch) return <Batch remember={remember} employee={employee} files={batch} titles={titles ?? []}
    reset={() => setBatch(undefined)} close={close} done={done}/>

  if (outcome === 'denied') return <Modal title="无法访问知识库" busy={false} close={reload}>
    <p role="alert">请重新核对权限。如已提交，请先回原员工知识库核对草稿，勿重复保存。</p>
  </Modal>
  if (outcome === 'unknown' || outcome === 'duplicate') return <Modal
    title={outcome === 'duplicate' ? '已有相同资料' : '保存结果待核实'} busy={false} close={reload}>
    <p role="alert">{outcome === 'duplicate'
      ? `请回 ${employee.name} 的知识库核对原资料及草稿，勿重复导入。`
      : `未收到有效回执，草稿可能已保存。请先回 ${employee.name} 的知识库核对草稿，勿重复保存。`}</p>
    <div className="modal-foot"><button className="primary" onClick={reload}>返回知识库核对草稿</button></div>
  </Modal>
  if (outcome === 'changed') return <Modal title="原资料已变更" busy={false} close={reload}>
    <p role="alert">原资料已换版或撤回。请重新读取后核对当前版本。</p>
    <div className="modal-foot"><button className="primary" onClick={reload}>重新读取知识库</button></div>
  </Modal>

  return <Modal title={root ? '更新知识版本' : '导入知识文档'} busy={busy} close={close}>
    <p>{root ? '更新' : '导入至'} <strong>{employee.name}</strong> 的知识库</p>
    <div className="document-import">
      {root && replace && <>
        <details>
          <summary>查看原文 · {original} · 第 {root.edition ?? 1} 版</summary>
          <div className="document-section" tabIndex={0}>{replace.map(part => part.content).join('\n')}</div>
        </details>
        {replace.length === 1 && <button type="button" className="text-btn"
          onClick={() => { void choose(); setManual(!manual); setTitle(original) }}>
          {manual ? '改用文件' : '直接编辑'}
        </button>}
      </>}
      {!manual && <>
        <p className="muted" id="document-hint">支持 Word（.docx）和 UTF-8 文本（TXT、Markdown、CSV）。每份不超过 2 MiB。{!root && '一次最多 10 份，合计不超过 8 MiB。'}选好文件后，服务端会先提取文字供你核对。</p>
        <label className="field">选择文件
          <input type="file" multiple={!root} accept=".txt,.md,.markdown,.csv,.docx" aria-describedby="document-hint"
            onChange={event => {
              const files = Array.from(event.currentTarget.files ?? [])
              if (root || files.length < 2) return void choose(files[0])
              if (sending.current) return
              void choose()
              if (files.length > 10 || files.reduce((sum, file) => sum + file.size, 0) > 8 * 1024 * 1024) {
                setIssue({error: new Error('一次最多 10 份，合计不超过 8 MiB。请分批选择。')})
                event.currentTarget.value = ''
              } else setBatch(files)
            }}/>
        </label>
        {pending && <Status>正在提取正文…</Status>}
      </>}
      {sections && <>
        <label className="field">资料标题
          <input maxLength={maximum} value={title} onChange={event => { check(false); setTitle(event.target.value) }}/>
        </label>
        {title.length > maximum && <p role="alert">请将标题缩短至 {maximum} 个字符以内。</p>}
        {!root && titles?.includes(title.trim()) && <p className="revision-note">已有同名资料。导入不同正文会保留两份。要修订原资料，请取消后选择“更新版本”。</p>}
      </>}
      {manual && <label className="field">新版正文
        <textarea rows={7} maxLength={12000} value={content}
          onChange={event => { check(false); setContent(event.target.value) }}/>
      </label>}
      {preview && <>
        <div className="document-nav">
          <strong role="status">正文预览 · 第 {index + 1} / {preview.sections.length} 段</strong>
          {preview.sections.length > 1 && <div>
            <button className="text-btn" type="button" disabled={!index}
              onClick={() => setIndex(index - 1)}>上一段</button>
            <button className="text-btn" type="button" disabled={index + 1 >= preview.sections.length}
              onClick={() => setIndex(index + 1)}>下一段</button>
          </div>}
        </div>
        <div className="document-section" role="region" aria-label="正文预览" key={index} tabIndex={0}>
          {preview.sections[index]}
        </div>
        <p className="muted">将保存为一份文档，共 {preview.sections.length} 段。原文件、图片和版式不会保存。先保存为草稿，发布前仅维护人可见。</p>
      </>}
      {root && replace && <>
        <p className="revision-note">发布后将整份替换第 {root.edition ?? 1} 版（共 {replace.length} 段）。
          {replace.some(part => part.graph?.facts.length) && <strong>换版将清除本资料全部图谱标注，请根据新原文重新标注。</strong>}
          保存后现行版仍有效。发布后旧版转入历史，引用旧资料的回答会隐藏。</p>
        {same ? <p className="muted" role="status">标题和正文未变更。</p>
          : sections && <label className="revision-check"><input type="checkbox" checked={checked}
            onChange={event => check(event.target.checked)}/>我已核对整份新内容，确认替换草稿</label>}
      </>}
      {issue && (issue.retry
        ? <Problem error={issue.error} retry={() => choose(issue.retry)}/>
        : <p className="form-error" role="alert">{reason(issue.error)}</p>)}
      <div className="modal-foot">
        <button className="secondary" type="button" onClick={close}>取消</button>
        <button className="primary" type="button" disabled={!enabled} onClick={confirm}>
          {root ? busy ? '正在替换…' : '保存换版草稿'
            : busy ? '正在导入…' : preview && issue ? '重试导入' : '保存导入草稿'}
        </button>
      </div>
    </div>
  </Modal>
}

type Row = {
  file: File
  title: string
  preview?: Preview
  checked: boolean
  state: '等待预览' | '正在预览' | '预览失败' | '待核对' | '正在保存' | '已保存' | '保存失败' | '结果待核实'
  problem?: string
}

function fileError(error: unknown) {
  return error instanceof ApiError && [400, 409, 413].includes(error.status ?? 0) &&
    ['INVALID_INPUT', 'INVALID_DOCUMENT', 'DOCUMENT_TOO_LARGE', 'KNOWLEDGE_EXISTS'].includes(error.code)
}

// A lost response cannot establish whether the transaction committed.
async function bounded<T>(request: Promise<T>) {
  let timer: number | undefined
  try {
    return await Promise.race([request, new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => reject(new Error('等待响应超时。')), 30000)
    })])
  } finally { window.clearTimeout(timer) }
}

function Batch({files, employee, titles, reset, close, done, remember}: Pick<Props, 'remember' | 'employee' | 'close' | 'done'> &
  {files: File[]; titles: string[]; reset: () => void}) {
  const [rows, setRows] = useState<Row[]>(() => files.map(file =>
    ({file, title: '', checked: false, state: '等待预览'})))
  const [active, select] = useState(0)
  const [phase, setPhase] = useState<'preview' | 'review' | 'saving' | 'finished' | 'stopped' | 'denied'>('preview')
  const generation = useRef(0)
  const submitted = useRef(false)
  const update = (index: number, patch: Partial<Row>) =>
    setRows(items => items.map((item, i) => i === index ? {...item, ...patch} : item))

  function stop(error: unknown, index: number, writing: boolean) {
    const expired = needsLogin(error) || error instanceof ApiError && error.status === 401
    const denied = expired || error instanceof ApiError && (error.status === 403 || error.status === 404)
    // respond() can reject the session after saveDraft() has committed.
    const state = !writing ? '预览失败' : denied && !expired ? '保存失败' : '结果待核实'
    if (denied) {
      remember?.()
      setRows(items => items.map((item, i) => ({
        ...item, preview: undefined, title: '', problem: undefined, state: i === index ? state : item.state,
      })))
      setPhase('denied')
    } else {
      update(index, {state, problem: writing ? '未收到有效回执。请先核对草稿，勿重复导入。' : reason(error)})
      setPhase('stopped')
    }
    select(index)
  }

  useLayoutEffect(() => {
    const version = ++generation.current
    async function prepare() {
      for (const [i, file] of files.entries()) {
        if (version !== generation.current) return
        if (!file.size || file.size > 2 ** 21 || !/\.(txt|md|markdown|csv|docx)$/i.test(file.name)) {
          update(i, {state: '预览失败', problem: '请使用非空 TXT、Markdown、CSV 或 DOCX，每份不超过 2 MiB。'})
          continue
        }
        update(i, {state: '正在预览'})
        try {
          const base64 = await encode(file)
          if (version !== generation.current) return
          const {title, sections} = await bounded(previewDocument(employee.id, file.name, base64))
          if (version !== generation.current) return
          if (typeof title !== 'string' || !Array.isArray(sections) || !sections.length ||
            !sections.every(s => typeof s === 'string' && s.trim())) throw new Error('预览不完整。')
          update(i, {state: '待核对', title, preview: {filename: file.name, base64, sections}})
        } catch (error) {
          if (version !== generation.current) return
          if (!fileError(error)) return stop(error, i, false)
          update(i, {state: '预览失败', problem: reason(error)})
        }
      }
      setPhase('review')
    }
    void prepare()
    return () => { generation.current++ }
  }, [files, employee.id])

  const row = rows[active]
  const selected = rows.filter(item => item.checked)
  const saved = rows.filter(item => item.state === '已保存').length
  const review = phase === 'review'
  const denied = phase === 'denied'
  const stopped = denied || phase === 'stopped'
  const ended = stopped || phase === 'finished'
  const conflict = (item: Row) => item.title.trim() && (titles.includes(item.title.trim()) ||
    rows.some(other => other !== item && other.title.trim() === item.title.trim()))
  const duplicate = (item: Row) => rows.some(other => other !== item && other.checked &&
    other.title.trim() === item.title.trim() && other.preview?.sections.join('') === item.preview?.sections.join(''))

  async function save() {
    if (submitted.current || !review || !selected.length) return
    submitted.current = true
    const version = generation.current
    const ids = new Set<string>()
    const result: BatchResult = rows.map(row => row.checked ? '未处理' :
      row.state === '预览失败' ? '预览失败' : '未选择')
    function record(index: number, state: BatchResult[number]) {
      result[index] = state
      remember?.([...result])
    }
    setPhase('saving')
    for (const [i, item] of rows.entries()) {
      if (!item.checked || !item.preview) continue
      const {filename, base64} = item.preview
      select(i)
      record(i, '结果待核实')
      update(i, {state: '正在保存'})
      try {
        const receipt = await bounded(importDocument(employee.id, filename, base64, item.title.trim()))
        if (version !== generation.current) return
        const base = receipt.base
        if (receipt.state !== 'draft' || typeof base?.id !== 'string' || !base.id.trim() ||
          ids.has(base.id.trim()) || base.generation !== 0 || base.revision !== 1) {
          throw new Error('保存回执不完整。')
        }
        ids.add(base.id.trim())
        record(i, '已保存')
        update(i, {state: '已保存'})
      } catch (error) {
        if (version !== generation.current) return
        if (fileError(error)) {
          record(i, '保存失败')
          update(i, {state: '保存失败', problem: reason(error)})
          continue
        }
        return stop(error, i, true)
      }
    }
    setPhase('finished')
  }

  const leave = stopped ? () => window.location.reload() : saved ? done : close
  return <Modal title={ended ? '导入结果' : '核对导入文档'} busy={phase === 'saving'} close={leave}>
    <div className="document-import batch-import">
      <p role="status">{!denied && <strong>{employee.name} · </strong>}共 {files.length} 份 · {ended || phase === 'saving'
        ? '已保存 ' + saved + ' 份草稿，尚未发布' : '已核对 ' + selected.length + ' 份，仅维护人可见'}</p>
      {denied && <p className="revision-note" role="alert">访问权限已变化，已停止处理并隐藏资料。恢复权限后，请先进入原员工知识库核对草稿，仅重新选择确定未保存的文件。</p>}
      {stopped && !denied && <p className="revision-note" role="alert">已停止后续处理。关闭将刷新页面，请重新进入该员工知识库，按标题和正文核对后再选择未保存的文件。</p>}
      <div className="batch-layout">
        <div className="batch-list" aria-label="文件列表" role="group">
          {rows.map((item, i) => <button type="button" key={i} aria-pressed={i === active}
            onClick={() => select(i)}>
            <strong>{denied ? '第 ' + (i + 1) + ' 份' : (i + 1) + '. ' + item.file.name}</strong>
            <span>{item.state === '待核对' ? ended ? item.checked ? '未处理' : '未选择'
              : item.checked ? '已核对' : '待核对' : ended && item.state === '等待预览' ? '未处理' : item.state}
              {!stopped && conflict(item) && ' · 同名'}</span>
          </button>)}
        </div>
        <section key={active}>
          {!denied && <strong>{row.file.name}</strong>}
          {row.problem && <p role="alert" className="form-error">{row.problem}</p>}
          {stopped && row.title && <p>资料标题 · {row.title}</p>}
          {!stopped && row.preview && <>
            <label className="field">资料标题
              <input value={row.title} maxLength={106} disabled={!review}
                onChange={event => {
                  const title = event.target.value
                  setRows(items => items.map(item => item === row ? {...item, title, checked: false}
                    : item.title.trim() === title.trim() && item.title.trim() !== row.title.trim()
                      ? {...item, checked: false} : item))
                }}/>
            </label>
            {conflict(row) && <p className="revision-note">{duplicate(row) ? '已选择相同标题和正文，请勿重复导入。'
              : '本批或知识库中已有同名资料。不同正文将分别保存，修订请使用“更新版本”。'}</p>}
            <div className="document-nav">正文预览 · 共 {row.preview.sections.length} 段</div>
            <div className="document-section" tabIndex={0} role="region" aria-label="正文预览">{row.preview.sections.join('')}</div>
            {review && <label className="revision-check"><input type="checkbox" checked={row.checked}
              disabled={!row.title.trim() || duplicate(row)} onChange={event => update(active, {checked: event.target.checked})}/>
              我已核对标题和全文，选入本次导入</label>}
          </>}
        </section>
      </div>
      {review && <p className="muted">只保存选中资料的文字，不保存原文件、图片或版式。更换文件会清空本次选择。保存中如需重新登录，请先核对草稿，勿重复导入。</p>}
      {phase === 'finished' && <p className="muted">请在知识库核对草稿。失败的文件可单独修正后重新选择。</p>}
      <div className="modal-foot">
        {ended ? <button className="primary" onClick={leave}>{stopped ? '刷新页面核对' : '返回知识库'}</button> : <>
          <button className="text-btn" onClick={reset}>重新选择文件</button>
          <button className="secondary" onClick={close}>取消</button>
          <button className="primary" disabled={!review || !selected.length} onClick={save}>
            {phase === 'preview' ? '正在预览…' : phase === 'saving' ? '正在保存…' : '保存已核对的 ' + selected.length + ' 份草稿'}
          </button>
        </>}
      </div>
    </div>
  </Modal>
}
