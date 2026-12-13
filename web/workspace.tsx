import {useEffect, useRef, useState} from 'react'
import type {Employee} from '../contracts.ts'
import * as api from './api.ts'
import type {TrialFeedback} from './schedules.tsx'
import {watchAccess} from './access.ts'
import {Brand, Glyph, IconButton, Problem, Status} from './ui.tsx'
import {Admin, ManagementNav, employeeEditor, type Editor, type Page} from './admin.tsx'
import {Chat, History, Selector} from './chat.tsx'
import type {ModelFeedback} from './models.tsx'
import {useConversations} from './conversations.ts'

type Props = {
  data: api.Workspace
  update: (session: api.Session, apply: (current: api.Workspace) => api.Workspace) => void
  logout: () => void
  changes: BroadcastChannel | null
}

type Lock = {error?: unknown; retry?: () => void}

export function Workspace({data, update, logout, changes}: Props) {
  const {session} = data
  const team = api.isTeam(session)
  const [lock, setLock] = useState<Lock>()
  const [page, setPage] = useState<Page>('chat')
  const [modelFeedback, remember] = useState<ModelFeedback>()
  useEffect(() => {
    if (page !== 'models' || !session.modelAdmin) remember(undefined)
  }, [page, session.modelAdmin])
  const [employeeId, select] = useState('')
  const [editor, edit] = useState<Editor>()
  const [knowledgeVersion, setKnowledgeVersion] = useState(0)
  const search = useRef<HTMLInputElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const refresh = useRef<() => void>(() => {})
  // watchAccess 锁屏会卸载 Admin。只在本次登录的排程页保留核对编号。
  const [trialFeedback, rememberTrial] = useState<TrialFeedback>()
  useEffect(() => {
    if (page !== 'schedules') rememberTrial(undefined)
  }, [page])
  const pendingThread = useRef<string | undefined>(undefined)
  const [unavailable, setUnavailable] = useState(false)
  const chat = useConversations(data, () => {
    setUnavailable(true)
    refresh.current()
  })
  const chatting = page === 'chat'

  useEffect(() => {
    document.title = (chatting ? '对话' : '管理工作台') + ' · SiSpace 硅基空间'
    return () => { document.title = 'SiSpace 硅基空间' }
  }, [chatting])

  useEffect(() => {
    if (!chatting || lock || editor) return
    function keys(event: KeyboardEvent) {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented || event.altKey || event.shiftKey) return
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k' || document.querySelector('dialog[open]')) return
      event.preventDefault()
      search.current?.focus()
      search.current?.select()
    }
    document.addEventListener('keydown', keys)
    return () => document.removeEventListener('keydown', keys)
  }, [chatting, lock, editor])

  // A new login unmounts this workspace. Within a login we re-authorize before
  // restoring drafts and never reuse an old thread, search result, or owner list.
  useEffect(() => {
    const lifetime = new window.AbortController()
    const invalidate = () => {
      chat.invalidate()
      setKnowledgeVersion(value => value + 1)
    }
    function broadcast(event: MessageEvent) {
      if (event.data === 'withdrawal' && !team) invalidate()
    }
    function restored(event: PageTransitionEvent) {
      if (event.persisted && !team) invalidate()
    }
    changes?.addEventListener('message', broadcast)
    window.addEventListener('pageshow', restored)
    refresh.current = watchAccess(session, lifetime.signal, () => {
      chat.suspend()
      update(session, () => ({session, employees: [], conversations: []}))
      setLock({})
      return next => {
        edit(current => current?.owner && !next.employees.some(item => item.id === current.owner &&
          item.access !== 'member') ? undefined : current)
        chat.resume(next)
        const wanted = pendingThread.current
        pendingThread.current = undefined
        if (wanted && next.conversations.some(item => item.id === wanted)) {
          chat.open('thread-' + wanted)
          setPage('chat')
        } else if (wanted) setUnavailable(true)
        update(session, () => next)
        setLock(undefined)
      }
    }, (error, retry) => {
      if (error instanceof api.ApiError && (error.status === 401 || error.status === 403)) remember(undefined)
      if (api.needsLogin(error) || error instanceof api.ApiError && (error.status === 401 || error.status === 403))
        rememberTrial(undefined)
      setLock({error, retry})
    })
    return () => {
      lifetime.abort()
      changes?.removeEventListener('message', broadcast)
      window.removeEventListener('pageshow', restored)
    }
  }, [session, team, changes, update])

  function open(next: Page, id?: string) {
    if (id) select(id)
    if (next !== 'chat') chat.hidePreview()
    setPage(next)
  }
  function start(id: string) {
    chat.start(id)
    open('chat')
    window.requestAnimationFrame(() => input.current?.focus())
  }
  function configure() {
    if (!chat.employee || chat.employee.access === 'member') return
    open('employees', chat.employee.id)
    edit(employeeEditor(session, chat.employee))
  }
  function saved(employee: Employee) {
    update(session, current => {
      const exists = current.employees.some(item => item.id === employee.id)
      const employees = exists ? current.employees.map(item => item.id === employee.id ? employee : item) : [...current.employees, employee]
      return {...current, employees}
    })
    select(employee.id)
    if (!chat.employee) chat.start(employee.id)
  }
  function withdrawn() {
    chat.invalidate()
    changes?.postMessage('withdrawal')
  }
  function syncModels(panel: api.ModelPanel) {
    const models = panel.models.filter(model => model.enabled).map(({id, name}) => ({id, name}))
    update(session, current => ({...current, session: {...current.session, models, defaultModelId: panel.defaultModelId}}))
  }

  if (lock) return <main className="boot">{lock.retry
    ? <Problem error={lock.error} retry={lock.retry}/> : <Status>正在核对访问权限…</Status>}</main>

  const offline = session.mode === 'offline'
  return <>
    <aside id="sidebar" aria-label="工作区导航">
      <Brand/>
      {chatting ? <History chat={chat} search={search} start={start}/>
        : <ManagementNav team={team} page={page} open={open} modelAdmin={session.modelAdmin}/>}
      <div className="rail-footer">
        <button className="switcher" onClick={() => open(chatting ? 'employees' : 'chat')}>
          <Glyph name={chatting ? 'console' : 'back'}/>{chatting ? '管理工作台' : '返回对话'}<Glyph name="right" size={15}/>
        </button>
        <div className="account">
          <span className="initial" aria-hidden="true">{Array.from(session.name)[0]}</span>
          <span className="identity"><span className="truncate">{session.name}</span>
            {team && <span className="caption truncate" title={session.organization}>{session.organization}</span>}
          </span>
          {team && <button className="text-btn" aria-label="退出登录" onClick={logout}>退出</button>}
        </div>
      </div>
    </aside>
    <main className="main">
      <header className="top">
        <div className="heading">{chatting ? <Selector chat={chat} data={data} start={start}/> : '管理工作台'}</div>
        <span className={offline ? 'mode' : 'mode online'}>
          <Glyph name={offline ? 'offline' : 'link'} size={15}/>{offline ? '本地检索' : '远程 API'}
        </span>
      </header>
      {unavailable && <div className="access-notice" role="status">
        数字员工或会话已不可用，已更新可用列表。
        <IconButton label="关闭提示" icon="close" onClick={() => setUnavailable(false)}/>
      </div>}
      {chatting ? <Chat chat={chat} data={data} manage={() => open('employees')} start={start} configure={configure} input={input}/>
        : <Admin key={knowledgeVersion} refresh={() => refresh.current()} openThread={id => {
          pendingThread.current = id
          refresh.current()
        }} trialFeedback={{value: trialFeedback, remember: rememberTrial}} page={page} data={data} open={open} employeeId={employeeId}
          start={start} saved={saved} withdrawn={withdrawn} editor={editor} edit={edit} syncModels={syncModels}
          modelFeedback={{feedback: modelFeedback, remember}}/>}
    </main>
  </>
}
