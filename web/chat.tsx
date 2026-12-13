import {Materials} from './materials.tsx'
import {Choices, QuestionDate} from './criteria.tsx'
import {ApiError, isTeam} from './api.ts'
import {useEffect, useId, useLayoutEffect, useRef, useState, type RefObject} from 'react'
import type {Message} from '../contracts.ts'
import type {Workspace} from './api.ts'
import {selectable, validVersion} from './stream.ts'
import {modelFailure, type Conversations} from './conversations.ts'
import {Avatar, Glyph, Modal, Problem, Status} from './ui.tsx'
import {Bubble, UserMessage, Welcome} from './messages.tsx'

type Props = {chat: Conversations; data: Workspace; start: (id: string) => void}
type HistoryProps = Omit<Props, 'data'> & {search: RefObject<HTMLInputElement | null>}

export function History({chat, start, search}: HistoryProps) {
  return <div className="rail-body">
    <button className="primary start" aria-current={chat.hasNewDraft && chat.inNewDraft ? 'true' : undefined}
      onClick={() => start(chat.view.employeeId)}>
      <Glyph name={chat.hasNewDraft ? 'note' : 'add'} size={19}/>
      {chat.hasNewDraft ? (chat.inNewDraft ? '新对话草稿' : '继续新对话草稿') : '新建对话'}
    </button>
    <label className="search">
      <Glyph name="search" size={17}/>
      <input aria-label="搜索会话" aria-keyshortcuts="Control+k Meta+k" placeholder="搜索会话" type="search" value={chat.query} ref={search}
        onChange={event => chat.search(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229 && chat.history[0]) {
            chat.open(chat.history[0].key)
          }
        }}/>
      <kbd>{navigator.platform.includes('Mac') ? '⌘ K' : 'Ctrl K'}</kbd>
    </label>
    <h2 className="caption">最近会话</h2>
    <div className="history">
      {!chat.history.length && <p className="no-history">{chat.query.trim() ? '未找到匹配的会话' : '暂无会话'}</p>}
      {chat.history.map(item => <button key={item.key} className="history-row" title={item.title} aria-label={item.title}
        aria-current={item.key === chat.view.key ? 'true' : undefined} onClick={() => chat.open(item.key)}>
        <Glyph name="chat" size={16}/><span className="truncate">{item.title}</span>
        {item.editDraft !== undefined ? <span className="read-only">待发送</span>
          : modelFailure(item.failure) ? <span className="read-only">只读</span>
          : item.failure instanceof ApiError && item.failure.code === 'KNOWLEDGE_AMBIGUOUS' ? <span className="read-only">待补充</span>
          : item.failure ? <span className="failed">待处理</span> : item.pending && <span className="spinner"/>}
      </button>)}
    </div>
  </div>
}

export function Selector({chat, data, start}: Props) {
  if (!chat.employee) return <>对话</>
  return <label className="selector" title="切换数字员工将打开新对话">
    <Avatar/><span className="truncate">{chat.employee.name}</span><Glyph name="down" size={15}/>
    <select aria-label="切换数字员工" value={chat.employee.id} onChange={event => start(event.target.value)}>
      {data.employees.map(item => <option key={item.id} value={item.id}>{item.name}{item.access === 'member' ? ' · 仅可咨询' : ''}</option>)}
    </select>
  </label>
}

type ChatProps = Props & {manage: () => void; configure: () => void; input: RefObject<HTMLTextAreaElement | null>}

type Locate = (turn: string, trigger: HTMLButtonElement) => void

function CorrectionReview({messages,round}: {messages: Message[]; round: number}) {
  const item = messages[(round-1)*2]
  const link = item?.correction
  if (!link || !selectable(item)) return null
  if ('replaces' in link && Number.isInteger(link.replaces) && link.replaces > 0 && link.replaces < round) {
    const index = (link.replaces-1)*2
    const original = messages[index], reply = messages[index+1]
    if (original?.role === 'user' && !original.redacted && reply?.role === 'assistant' && !reply.redacted && !reply.draft)
      return <details className="correction-review">
        <summary>本次更正替代第 {link.replaces} 轮同项数量 · 核对原话</summary>
        <div>第 {link.replaces} 轮 · {original.text}</div>
        <div>第 {round} 轮 · {item.text}</div>
      </details>
  }
  return <div className="correction-review">无法确定对应的原轮，请先人工核对事项、数量和单位。</div>
}

function SelectedOriginal({row,remove,locate}: {locate: Locate; row: Conversations['selected'][number]; remove: Conversations['remove']}) {
  const {ref,round,text} = row
  const [expanded,setExpanded] = useState(false)
  const action = expanded ? '收起全文' : '展开全文'
  return <>
    <div className="writing-line">
      <span>第 {round} 轮</span><span className="truncate" title={expanded ? undefined : text}>{!expanded && text}</span>
      <button type="button" className="text-btn" aria-expanded={expanded} aria-label={action+'（第 '+round+' 轮）'}
        onClick={() => setExpanded(!expanded)}>{action}</button>
      <button className="text-btn" type="button" onClick={event => locate(ref.turn,event.currentTarget)}>回看原文</button>
      <button className="text-btn" type="button" onClick={() => remove(ref.turn)}>移除</button>
    </div>
    {expanded && <div className="writing-original" tabIndex={0}>{text}</div>}
  </>
}

function WritingPanel({chat,locate,exit}: {chat: Conversations; locate: Locate; exit: () => void}) {
  const {view:{writing,thread}, selected, stale, intent} = chat
  if (!writing || !thread) return null
  const version = writing.target?.revision
  const round = thread.messages.findIndex(m => m.id === version + '-a')
  return <section className="writing-panel" aria-label="拟稿依据">
    <div className="writing-line">
      <strong>{stale ? '请重新选稿' : version ? '修改第 ' + (round+1)/2 + ' 轮的稿件' : '新建本人稿'}</strong>
      <span>仅本人可见 · 未发送、未办理</span>
      <button type="button" className="text-btn" onClick={exit}>退出拟稿</button>
    </div>
    {stale ? <p role="alert">依据或版本已变化，请退出后重新选择。</p> :
      writing.notice && <p role="alert">{writing.notice}</p>}
    {!stale && <div className="writing-list">
      {selected.map(row => <div key={row.ref.turn+':'+row.ref.revision}>
        <SelectedOriginal row={row} remove={chat.remove} locate={locate}/>
        <CorrectionReview messages={thread.messages} round={row.round}/>
      </div>)}
    </div>}
    <div role="status">{stale ? null : !chat.originals.length ? '当前没有可用依据，请退出拟稿。' : !selected.length ? '请从上方本人消息中选择依据。' :
      intent?.action === 'replace' ? '请核对全部依据。将重新拟稿，不沿用旧正文。改选后旧稿会隐藏。' :
      '已选 ' + selected.length + '/6 条原话' + (intent?.action === 'revise' ? '，将沿用这版正文。' : '，请核对是否包含最新更正。')}</div>
  </section>
}

export function Chat({chat, data, manage, start, configure, input}: ChatProps) {
  const {view, employee, loading, draft, editing} = chat
  const {thread, pending, failure, loadError, preview} = view
  const issue = modelFailure(failure)
  const writing = view.writing
  const draftAction = chat.intent?.action === 'replace' ? '确认依据并重拟' :
    chat.intent?.action === 'revise' ? '确认修改这份稿' : '用这些依据拟稿'
  const [switchTo, confirmSwitch] = useState<string>()
  const nextVersion = switchTo && chat.versions.get(switchTo)
  const [materials, choose] = useState('')
  const context = chat.version + ':' + view.key
  useEffect(() => { choose(''); confirmSwitch(undefined) }, [context, thread])
  const [exiting,setExiting] = useState(false)
  useLayoutEffect(() => { setExiting(false) }, [context,thread,writing,pending,chat.canConsult])
  useEffect(() => {
    if (!writing && document.activeElement === document.body) input.current?.focus()
  }, [!!writing,input])
  const [review,setReview] = useState<{turn:string; trigger:HTMLButtonElement}>()
  useLayoutEffect(() => {
    setReview(undefined)
  }, [context,thread,!!writing,writing?.target?.revision,pending,chat.canConsult])
  useLayoutEffect(() => {
    if (review && !review.trigger.isConnected) setReview(undefined)
  })
  const locate: Locate = (turn,trigger) => {
    const origin = document.getElementById('origin-'+turn)
    if (!origin) return
    setReview({turn,trigger})
    origin.focus()
    origin.scrollIntoView?.({block:'start'})
  }
  function returnToReview() {
    setReview(undefined)
    const trigger = review?.trigger
    if (!trigger?.isConnected || trigger.closest('details:not([open])')) return
    trigger.focus({preventScroll:true})
    trigger.scrollIntoView?.({block:'center'})
  }
  const feed = useRef<HTMLDivElement>(null)
  const editButton = useRef<HTMLButtonElement>(null)
  const returningFromEdit = useRef(false)
  const editorContext = useId()
  const pinned = useRef(true)
  const disabled = Boolean(loading || (pending && !editing) || loadError)
  const tooLong = draft.length > 4000
  function cancelEdit() {
    returningFromEdit.current = true
    choose('')
    chat.cancelEdit()
  }
  function edit(value?: string) {
    chat.edit(value)
  }
  useLayoutEffect(() => {
    if (returningFromEdit.current) {
      returningFromEdit.current = false
      editButton.current?.focus()
    } else if (editing) input.current?.focus()
  }, [editing, view.key, input])
  useEffect(() => {
    pinned.current = true
    if (feed.current) feed.current.scrollTop = thread || pending ? feed.current.scrollHeight : 0
    if (thread && !disabled && document.activeElement === document.body) input.current?.focus()
  }, [view.key, thread, pending, failure, disabled, input])
  useLayoutEffect(() => {
    if (preview && pinned.current && feed.current) feed.current.scrollTop = feed.current.scrollHeight
  }, [preview])
  if (!employee) return <section className="empty">还没有可用的数字员工
    <button className="secondary" onClick={manage}>前往我的数字员工</button>
  </section>
  if (!chat.canConsult) return <section className="empty">
    <p role="status">暂时无法核对咨询权限，请刷新后继续。</p>
    <button className="secondary" onClick={chat.refreshAccess}>刷新咨询权限</button>
  </section>

  return <section className="chat">
    {exiting && writing && thread && !pending && <Modal title="退出拟稿？" busy={false} close={() => setExiting(false)}>
      <p>退出将清除未提交的要求和选材，已生成的稿件和原咨询输入不受影响。</p>
      <div className="reply-actions">
        <button type="button" className="secondary" onClick={() => setExiting(false)}>继续拟稿</button>
        <button type="button" className="primary" onClick={chat.exitWriting}>放弃并退出</button>
      </div>
    </Modal>}
    {nextVersion && !pending && <Modal title="切换稿件？" busy={false} close={() => confirmSwitch(undefined)}>
      <p>当前未提交的要求和选材将清除，已生成的稿件不受影响。</p>
      <div className="reply-actions">
        <button className="secondary" onClick={() => confirmSwitch(undefined)}>留在当前稿</button>
        <button className="primary" onClick={() => {
          chat.continueDraft(nextVersion)
          confirmSwitch(undefined)
        }}>清除并切换</button>
      </div>
    </Modal>}
    {chat.discardedDraft && <p className="access-notice" role="status">咨询权限已更新，失效的草稿已清除。</p>}
    <div className="feed" aria-label="对话内容" tabIndex={0} ref={feed} onScroll={event => {
      const area = event.currentTarget
      pinned.current = area.scrollHeight - area.scrollTop - area.clientHeight < 48
    }}>
      {loading ? <Status>正在读取会话…</Status>
        : loadError ? <Problem error={loadError} retry={chat.reload}/>
        : !pending && !thread ? <Welcome employee={employee} fill={text => {
          chat.writeDraft(text)
          input.current?.focus()
        }}/>
        : <div className="log" role="log" key={context}>
          {thread?.messages.map((item,index) => {
            const ref = selectable(item)
            const version = validVersion(item,thread.messages) ? item.draft : undefined
            const chosen = chat.selected.some(row => row.ref.turn === item.id)
            const current = version && chat.versions.get(version.draft) === version
            return <Bubble key={item.id} item={item} employee={employee} verify={chat.verify}>
              {ref ? <div className="origin-actions">
                {review?.turn === ref.turn && <button type="button" className="text-btn" onClick={returnToReview}>
                  {review.trigger.closest('details') ? '返回稿件依据' : '返回拟稿依据'}
                </button>}
                <button className="text-btn" disabled={!!pending || chosen || chat.stale || chat.selected.length >= 6}
                  onClick={() => chat.select(ref)}>{chosen ? '已选作依据' : '选作拟稿依据'}</button>
              </div> :
                version ? <div className="draft-result">
                  <strong>第 {(index+1)/2} 轮稿件 · 仅本人可见 · 未发送、未办理</strong>
                  <details onToggle={event => {
                    const details = event.currentTarget
                    if (!details.open && details.contains(review?.trigger ?? null)) setReview(undefined)
                  }}><summary>查看依据（{version.sources.length}）</summary>
                    {chat.originals.filter(row => version.sources.some(r => r.turn === row.ref.turn)).map(row =>
                      <button className="text-btn" key={row.ref.turn} onClick={event => locate(row.ref.turn,event.currentTarget)}>
                        第 {row.round} 轮 · {row.text}
                      </button>)}
                  </details>
                  {current && !pending && writing?.target?.revision !== version.revision &&
                    <button className="secondary" onClick={() => {
                      if (writing?.text.trim()) return confirmSwitch(version.draft)
                      chat.continueDraft(version)
                      input.current?.focus()
                    }}>{writing ? '切换到这份稿' : '继续改这份稿'}</button>}
                </div> : null}
            </Bubble>
          })}
          {pending && <>
            <UserMessage text={pending.text} label={editing ? '原问题' : undefined}/>
            {editing ? null : issue ? <div role="alert" className="problem">
              {issue === 'MODEL_CHANGED' ? <span>对话模型已变更，本次提问未完成。历史消息仍可查看，请新建对话继续。</span>
                : employee.access === 'member' ? <span>对话模型不可用，请联系数字员工负责人，恢复后新建对话。</span>
                : <><span>对话模型不可用，请重新选择模型后新建对话。</span>
                  <button className="text-btn" onClick={configure}>选择模型</button></>}
              <button className="secondary" onClick={() => start(employee.id)}>开启新对话</button>
            </div> : failure ? <Problem error={failure}>
              {!chat.canEdit && <button className="secondary" onClick={chat.reconcile}>核对结果</button>}
              <Choices scopes={chat.scopes} choice={chat.choice} select={edit}/>
              {chat.dateChange ? <div className="graph-choices" role="group" aria-label="选择重新提问的日期">
                <button className="secondary" ref={editButton} onClick={() => edit(chat.dateChange?.original)}>按原日期编辑</button>
                <span>{chat.dateChange.original}</span>
                <button className="secondary" onClick={() => edit()}>按今天编辑</button>
                <span>以发送时的北京时间为准</span>
              </div> : chat.canEdit && <button className="text-btn" ref={editButton} onClick={() => edit()}>
                {chat.clarify ? '补充问题' : '编辑问题'}
              </button>}
            </Problem> : view.checking ? <Status>正在核对原请求…</Status> : chat.generating ? <article className="reply preview" aria-label="生成中的临时回复" aria-busy="true"
              onCopy={event => event.preventDefault()} onDragStart={event => event.preventDefault()}>
              <Avatar/>
              <div className="reply-body">
                <strong>{employee.name}</strong>
                <span className="progress-label"><span className="spinner"/>正在生成</span>
                {preview && <p className="prose">{preview}</p>}
              </div>
            </article> : <Status>正在处理…</Status>}
          </>}
        </div>}
    </div>
    <div className="composer-wrap">
      <form className="composer" onSubmit={event => { event.preventDefault(); if (!tooLong) chat.send() }}>
        {writing && !pending && <WritingPanel key={context+':'+writing.target?.revision} chat={chat} locate={locate}
          exit={() => writing.text.trim() ? setExiting(true) : chat.exitWriting()}/>}
        {pending?.draft && <div className="writing-line">本人拟稿 · 未发送、未办理</div>}
        {editing && <div className="reply-actions" style={{margin:'0 0 8px'}}>
          <span id={editorContext}><strong>编辑原问题</strong><span className="keys"> · {view.id ? '发送到原会话' : '发送后开启新对话'}</span></span>
          <button type="button" className="text-btn" onClick={cancelEdit}>取消编辑</button>
          {chat.hasNewDraft && <button type="button" className="secondary" onClick={() => start(employee.id)}>返回新对话草稿</button>}
        </div>}
        {tooLong && <p className="form-error" role="alert">请缩短问题。含日期和适用条件最多 4000 个字符。</p>}
        <textarea ref={input} aria-label="输入消息" aria-describedby={editing ? editorContext : undefined}
          rows={2} maxLength={4000} value={draft} disabled={disabled}
          placeholder={writing ? '输入拟稿或修改要求…' : issue ? '当前对话只读' : '给' + employee.name + '发送消息…'} onChange={event => chat.writeDraft(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'Escape' && editing) {
              event.preventDefault()
              cancelEdit()
              return
            }
            if (writing || event.key !== 'Enter' || event.shiftKey) return
            event.preventDefault()
            // Holding Enter can outlast the attachment dialog and reach the newly focused composer.
            if (!event.repeat && !tooLong && draft.trim()) chat.send()
          }}/>
        <div className="composer-foot">
          <button className="text-btn materials" type="button" disabled={disabled} aria-label="添加对话资料"
            onClick={()=>choose(context)}><Glyph name="note" size={16}/><span>资料</span></button>
          <QuestionDate key={context} question={draft} disabled={disabled} apply={text => {
            chat.writeDraft(text)
            window.requestAnimationFrame(() => input.current?.focus())
          }}/>
          <span className="keys">{writing ? 'Enter 换行' : issue ? '请开启新对话' : 'Enter 发送，Shift + Enter 换行'}</span>
          {view.checking || chat.generating ? <button className="stop" type="button" onClick={chat.stop}>
            <span aria-hidden="true"/>{view.checking ? '停止核对' : '停止生成'}
          </button> : writing ? chat.originals.length > 0 && <button className="primary" type="button" onClick={chat.submitDraft}
            disabled={disabled || !chat.intent || tooLong || !draft.trim()}>{draftAction}</button> :
          <button className="send" type="submit" aria-label="发送" disabled={tooLong || disabled || !draft.trim()}>
            <Glyph name="send" size={21}/>
          </button>}
        </div>
      </form>
      {materials===context && !disabled && <Materials key={context} employeeId={employee.id} team={isTeam(data.session)}
        draft={draft} close={()=>choose('')} useText={text=>{
          chat.writeDraft(text)
          choose('')
          window.requestAnimationFrame(()=>input.current?.focus())
        }}/>}
      <p className="disclaimer">{data.session.mode === 'offline'
        ? '本地检索仅提供知识摘录，不调用模型' : '问题、近期对话和相关资料会发给已授权的远程模型，请核对回复'}</p>
    </div>
  </section>
}
