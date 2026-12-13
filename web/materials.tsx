import {useId, useLayoutEffect, useRef, useState} from 'react'
import {ApiError, request} from './api.ts'
import {Modal, Problem, reason, Status} from './ui.tsx'
import {encode} from './import.tsx'
import type {Memo, Notebook} from '../identity/personal.ts'

const areas: Record<string,string> = {employees:'员工与知识', turns:'对话', models:'模型管理', collaboration:'协作',
  workflows:'办理', schedules:'任务', personal:'备忘', attachments:'附件预览',logout:'退出登录'}

type Props = {employeeId:string; team:boolean; draft:string; close:()=>void; useText:(text:string)=>void}

type FilePreview =
  | {state:'reading'; filename:string}
  | {state:'ready'; filename:string; paragraphs:string[]}
  | {state:'failed'; filename:string; error:unknown; retry?:File}

function AttachmentExcerpt({employeeId, draft, useText}: Pick<Props,'employeeId'|'draft'|'useText'>) {
  const [preview, setPreview] = useState<FilePreview>()
  const [part, setPart] = useState(0)
  const [excerpt, setExcerpt] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const latest = useRef(0)
  const added = useRef(false)
  const capacityId = useId()
  const original = preview?.state === 'ready' ? preview.paragraphs[part] : ''
  const prefix = draft ? draft + '\n\n' : ''
  const remaining = 4000 - prefix.length - excerpt.length
  const canAdd = preview?.state === 'ready' && Boolean(excerpt.trim()) && remaining >= 0
  const canReplace = preview && preview.state !== 'failed'

  useLayoutEffect(() => () => { latest.current++ }, [])

  async function read(file?:File) {
    const attempt = ++latest.current
    setPart(0)
    setExcerpt('')
    setPreview(undefined)
    if (!file) {
      if (input.current) input.current.value = ''
      return
    }
    const filename = file.name
    if (!file.size || file.size > 2 * 1024 * 1024) {
      if (input.current) input.current.value = ''
      setPreview({state:'failed', filename, error:Error('请选择非空且不超过 2 MiB 的文件。')})
      return
    }
    setPreview({state:'reading', filename})
    try {
      const base64 = await encode(file)
      if (attempt !== latest.current) return
      const {sections} = await request<{sections:string[]}>('/attachments', 'POST', {employeeId, filename, base64})
      if (attempt !== latest.current) return
      // Parser chunks preserve the original delimiters, even across a chunk boundary.
      const text = sections.join('')
      const paragraphs = text.split(/\.docx$/i.test(filename) ? /\n+/ : /\n(?:[^\S\n]*\n)+/)
        .filter(paragraph => paragraph.trim())
      if (!paragraphs.length) throw Error('没有可预览的正文，请重新选择文件。')
      setPreview({state:'ready', filename, paragraphs})
      setExcerpt(paragraphs[0])
    } catch (error) {
      if (attempt !== latest.current) return
      if (input.current) input.current.value = ''
      setPreview({state:'failed', filename, error, retry:error instanceof ApiError ? undefined : file})
    }
  }

  function addToDraft() {
    if (!canAdd || added.current) return
    added.current = true
    useText(prefix + excerpt)
  }

  return <div className="document-import">
    <label className="field" style={canReplace ? {display:'flex', alignItems:'center', whiteSpace:'nowrap'} : undefined}>
      {canReplace ? '更换文件' : '选择文件'}
      <input ref={input} type="file" accept=".txt,.md,.markdown,.csv,.docx" onChange={e=>void read(e.target.files?.[0])}/>
    </label>
    {!preview && <p className="material-info">选择有权使用的 TXT、Markdown、CSV 或 DOCX 文件，最多 2 MiB。文件仅供预览。</p>}
    {preview?.state === 'reading' && <>
      <Status>正在读取 {preview.filename}…</Status>
      <button type="button" className="text-btn" onClick={()=>void read()}>取消预览</button>
    </>}
    {preview?.state === 'failed' && <>
      <p className="material-info">{preview.filename} · 预览失败</p>
      <Problem error={preview.error} retry={preview.retry && (()=>void read(preview.retry))}/>
    </>}
    {preview?.state === 'ready' && <>
      <div style={{display:'flex', alignItems:'center', justifyContent:'space-between', gap:12, marginTop:12}}>
        <p className="material-info" style={{margin:0, minWidth:0}}>{preview.filename} · 共 {preview.paragraphs.length} 段</p>
        {preview.paragraphs.length > 1 && <label className="field" style={{display:'flex', alignItems:'center',
          flexShrink:0, margin:0, whiteSpace:'nowrap'}}>选择段落
          <select value={part} onChange={e=>{
            const next = Number(e.target.value)
            setPart(next)
            setExcerpt(preview.paragraphs[next])
          }}>{preview.paragraphs.map((_,index)=><option key={index} value={index}>第 {index+1} 段</option>)}</select>
        </label>}
      </div>
      <div style={{display:'grid', gridTemplateColumns:'repeat(2, minmax(0, 1fr))', alignItems:'start', gap:12}}>
        <div className="field">
          <span>第 {part+1} 段原文</span>
          <div className="document-section" role="region" aria-label={`第 ${part+1} 段原文`}
            key={part} tabIndex={0} style={{height:'min(24vh, 174px)'}}>{original}</div>
        </div>
        <label className="field">待加入草稿的摘录
          <textarea value={excerpt} rows={6} style={{height:'min(24vh, 174px)'}} aria-describedby={capacityId}
            onChange={e=>setExcerpt(e.target.value)}/>
        </label>
      </div>
      <div className="material-buttons" style={{justifyContent:'flex-end', marginTop:4}}>
        <button className="text-btn" type="button" disabled={excerpt === original} onClick={()=>setExcerpt(original)}>还原为原文</button>
        <button className="text-btn" type="button" disabled={!excerpt} onClick={()=>setExcerpt('')}>清空摘录</button>
      </div>
      {excerpt !== original && <p className="material-info">换段、换文件或离开预览会丢弃本段尚未加入的编辑。</p>}
      <p id={capacityId} role="status" className={remaining < 0 && excerpt.trim() ? 'form-error' : 'material-info'}>
        {!excerpt.trim() ? '摘录为空。' : remaining < 0 ? `超出草稿上限 ${-remaining} 个字符，请精简摘录。` :
          `加入后还可输入 ${remaining} 个字符。`}
      </p>
      <div className="modal-foot material-buttons" style={{marginTop:12}}>
        <span className="material-info" style={{margin:0, marginRight:'auto'}}>保留原草稿，发送前可继续编辑。</span>
        <button type="button" className="primary" disabled={!canAdd} onClick={addToDraft}>加入草稿</button>
      </div>
    </>}
  </div>
}

export function Materials(props: Props) {
  return <MaterialPanel key={JSON.stringify([props.employeeId, props.team])} {...props}/>
}

function MaterialPanel({employeeId, team, draft, close, useText}: Props) {
  const [page,tab] = useState<'file'|'notes'|'events'>('file')
  const [book,load] = useState<Notebook>()
  const [text,type] = useState('')
  const [title,name] = useState('')
  const [selected,select] = useState<Memo>()
  const [error,show] = useState('')
  const [confirm,ask] = useState(false)
  const [busy,setBusy] = useState(false)
  const room = 4000-draft.length-(draft ? 2:0)
  const [reading,read] = useState<'list'|'review'>()
  const sequence = useRef(0)
  const reviewing = useRef(false)
  const inserted = useRef(false)
  const dirty = selected && (selected.title !== title || selected.text !== text)
  const canAdd = !dirty && !confirm && !reading && !busy && !!text.trim() && text.length <= room

  function validate(next: Notebook) {
    if (!Array.isArray(next.notes) || !Array.isArray(next.events) ||
        next.notes.some(n=>!n || ![n.id,n.version,n.title,n.text].every(v=>typeof v==='string' && v.trim())) ||
        new Set(next.notes.map(n=>n.id)).size !== next.notes.length) {
      throw Error('未收到完整列表，请重新读取。')
    }
  }
  function cancelRead() {
    sequence.current++
    reviewing.current = false
    read(undefined)
  }
  useLayoutEffect(() => () => { sequence.current++ }, [])
  useLayoutEffect(() => {
    if (reviewing.current) {
      cancelRead()
      show('当前问题已变化，未加入。请核对后再试。')
    }
  }, [draft])

  function choose(item?:Memo) {
    cancelRead()
    select(item)
    ask(false)
    type(item?.text ?? '')
    name(item?.title ?? '')
    show('')
  }
  function edited() {
    cancelRead()
    ask(false)
    show('')
  }
  async function change(method:'GET'|'POST'|'DELETE', body?:unknown) {
    const ticket = ++sequence.current
    if (method === 'GET') read('list')
    else setBusy(true)
    show('')
    try {
      const next = await request<Notebook>('/personal',method,body)
      if (ticket !== sequence.current) return
      validate(next)
      load(next)
      // 新建回执只有列表，不能靠同名标题推断新条目。
      choose(method === 'POST' && selected ? next.notes.find(n=>n.id===selected.id) : undefined)
      setBusy(false)
    } catch(e) {
      if (ticket !== sequence.current) return
      if (e instanceof ApiError && (e.status===401 || e.status===403)) { load(undefined); choose() }
      show(reason(e))
      setBusy(false)
      read(undefined)
    }
  }
  function switchTo(next: typeof page) {
    if (page===next) return
    tab(next); choose(); load(undefined)
    if(next!=='file') void change('GET')
  }
  async function add() {
    if (!canAdd || reviewing.current || inserted.current) return
    if (selected) {
      const ticket = ++sequence.current
      reviewing.current = true
      read('review')
      show('')
      try {
        // GET 由服务端按当前组织和本人过滤，沿用发起会话的 CSRF 绑定。
        const latest = await request<Notebook>('/personal')
        if (ticket !== sequence.current) return
        validate(latest)
        const current = latest.notes.find(n=>n.id===selected.id)
        if (!current ||
            current.version !== selected.version || current.title !== title || current.text !== text) {
          load(latest)
          choose()
          show(current ? '备忘已变更，未加入。请重新选择并核对最新内容。' :
            '备忘已删除或不可用，未加入。请选择其他备忘。')
          return
        }
      } catch(e) {
        if (ticket !== sequence.current) return
        if (e instanceof ApiError && (e.status===401 || e.status===403)) { load(undefined); choose() }
        else cancelRead()
        show('未加入。' + reason(e))
        return
      }
    }
    inserted.current = true
    useText((draft ? draft+'\n\n' : '') + text)
  }
  return <Modal title="对话资料" busy={busy} close={()=>{ cancelRead(); close() }}>
    <div className="material-tabs">
      <button type="button" aria-pressed={page==='file'} onClick={()=>switchTo('file')}>文件摘录</button>
      {team && <>
        <button type="button" aria-pressed={page==='notes'} onClick={()=>switchTo('notes')}>个人备忘</button>
        <button type="button" aria-pressed={page==='events'} onClick={()=>switchTo('events')}>操作记录</button>
      </>}
    </div>
    {page==='file' && <AttachmentExcerpt key={employeeId} employeeId={employeeId} draft={draft} useText={useText}/>}
    {page==='notes' && book && <>
      <p className="material-info">仅本人可见，不会自动共享。更正或删除只影响备忘，不会改动已加入的草稿或已发对话。</p>
      <label className="field">我的备忘<select value={selected?.id??''} onChange={e=>choose(book.notes.find(n=>n.id===e.target.value))}>
        <option value="">新建备忘</option>{book.notes.map(n=><option key={n.id} value={n.id}>{n.title}</option>)}
      </select></label>
      <label className="field">标题<input maxLength={50} value={title} onChange={e=>{ edited(); name(e.target.value) }}/></label>
    </>}
    {page==='events' && book && <>
      <p className="material-info">最近 100 次操作，仅记录接口返回状态。涉及办理结果，请以事项详情和有效回执为准。</p>
      {!book.events.length ? <p>尚无操作记录</p> : <ol className="material-log">{book.events.map((e,i)=>
        <li key={i}><time>{new Date(e.at).toLocaleString('zh-CN',{hour12:false})}</time><strong>{areas[e.area]}</strong>
        <span>{e.status===499?'中断':'HTTP '+e.status}</span></li>)}</ol>}
    </>}
    {busy && <Status>正在提交…</Status>}
    {reading && <Status>{reading==='review' ? '正在核对最新备忘…' : '正在读取…'}</Status>}
    {page!=='file' && !book && !reading && error &&
      <button type="button" className="secondary" onClick={()=>void change('GET')}>重新读取</button>}
    {error && <p role="alert" className="form-error">{error}</p>}
    {page==='notes' && book && <>
      <label className="field">备忘内容<textarea value={text} rows={6} maxLength={1200}
        onChange={e=>{ edited(); type(e.target.value) }}/></label>
      <p className="material-info">{dirty ? '修改尚未保存，请先保存再加入。' :
        selected ? '核对最新内容后追加到当前问题，不会发送。' : '新写的文字可直接加入当前问题，不会自动保存或发送。'}
        {text.length>room ? `超出草稿上限 ${text.length-room} 个字符。` : `还可加入 ${room-text.length} 个字符。`}</p>
      {(dirty || !selected && (title || text)) && <p className="material-info">换选或离开会丢弃未保存的修改。</p>}
      {dirty && <button type="button" className="text-btn" onClick={()=>choose(selected)}>放弃修改</button>}
      {confirm && <p role="alert">确认删除《{selected?.title}》？删除后无法恢复。</p>}
      <div className="modal-foot material-buttons">
        {selected && <button className="text-btn" type="button" disabled={!!reading || !!dirty} onClick={()=>confirm ?
          void change('DELETE',{id:selected.id, version:selected.version}):ask(true)}>{confirm?'确认删除':'删除备忘'}</button>}
        {confirm ? <button type="button" className="secondary" onClick={()=>ask(false)}>取消删除</button> :
          <button type="button" className="secondary" disabled={!!reading || !title.trim() || !text.trim() || !!selected && !dirty}
            onClick={()=>void change('POST',{title,text,id:selected?.id,version:selected?.version})}>保存备忘</button>}
        <button type="button" className="primary" disabled={!canAdd}
          onClick={()=>void add()}>放入输入框</button>
      </div>
    </>}
  </Modal>
}
