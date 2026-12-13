import {useEffect, useLayoutEffect, useRef, useState} from 'react'
import {sameSources, selectable, validVersion} from './stream.ts'
import type {DraftIntent, DraftSource, DraftVersion, Employee, Message, Question, Thread} from '../contracts.ts'
import * as api from './api.ts'
import {withChoice, withScope} from '../knowledge/ontology.ts'

type Writing = {text: string; sources: DraftSource[]; target?: DraftVersion; notice?: string}

type View = {
  writing?: Writing
  key: string
  employeeId: string
  accessVersion: string | undefined | null
  id?: string
  title: string
  draft: string
  editDraft?: string
  thread?: Thread
  pending?: Question
  checking?: boolean
  preview?: string
  failure?: Error
  loadError?: Error
}

type State = {active: string; views: View[]; version: number; locked: boolean; discardedDraft?: boolean}

function consultationVersion(employee?: Employee) {
  if (!employee) return null
  if (employee.access !== 'member') return undefined
  const version = employee.accessVersion
  return typeof version === 'string' && version.length === 64 && !/[^0-9a-f]/.test(version) ? version : null
}

function blank(employeeId: string, accessVersion?: View['accessVersion']): View {
  return {key: 'draft-' + employeeId, employeeId, accessVersion, draft: '', title: ''}
}

function isNewDraft(view: View) {
  return !view.id && !view.pending
}

function initial(data: api.Workspace): State {
  const drafts = data.employees.map(item => blank(item.id, consultationVersion(item)))
  const rows = data.conversations.flatMap(item => {
    const draft = drafts.find(row => row.employeeId === item.employeeId)
    return draft && draft.accessVersion !== null
      ? [{...item, accessVersion: draft.accessVersion, key: 'thread-' + item.id, draft: ''}] : []
  })
  return {active: drafts[0]?.key ?? '', views: [...rows, ...drafts], version: 0, locked: false}
}

// Only restore user input to the same employee and, when applicable, the same chat.
// An ambiguous in-flight request is checked with its original key on explicit retry.
function restore(state: State, data: api.Workspace) {
  const next = initial(data)
  next.version = state.version
  for (const prior of state.views) {
    const fresh = next.views.find(item => item.key === 'draft-' + prior.employeeId)
    if (fresh && prior.key === state.active) next.active = fresh.key
    if (!fresh || fresh.accessVersion === null || fresh.accessVersion !== prior.accessVersion) {
      if (prior.draft || prior.pending || prior.writing) next.discardedDraft = true
      continue
    }
    if (prior.pending && !prior.id) {
      next.views.unshift({...prior, title: prior.pending.text.slice(0, 56)})
      if (prior.key === state.active) next.active = prior.key
      continue
    }
    const target = next.views.find(item => item.employeeId === prior.employeeId && item.id === prior.id && !item.pending)
    if (!target) continue
    target.draft = prior.draft
    target.writing = prior.writing
    target.editDraft = prior.editDraft
    target.pending = prior.pending
    target.failure = prior.failure
    if (prior.key === state.active) next.active = target.key
  }
  return next
}

function change(state: State, key: string, patch: Partial<View>) {
  return {...state, views: state.views.map(view => view.key === key ? {...view, ...patch} : view)}
}

function pendingKey(question: Question) {
  return 'request-' + question.requestId
}

export function modelFailure(error?: Error) {
  if (error instanceof api.ApiError && (error.code === 'MODEL_CHANGED' || error.code === 'MODEL_UNAVAILABLE')) {
    return error.code
  }
}

function clearChoices(error?: Error) {
  return error instanceof api.ApiError && (error.scopes?.length || error.choice)
    ? new api.ApiError('知识或权限已更新。请重新核对问题和适用条件。',error.code) : error
}

function discardPreviews(state: State): State {
  return {...state, views: state.views.map(item => item.preview === undefined ? item : {...item, preview: undefined})}
}

type StreamAttempt = {controller: AbortController; question: Question}

function cancelAll(streams: Map<string, StreamAttempt>) {
  for (const stream of streams.values()) stream.controller.abort()
  streams.clear()
}

export function useConversations(data: api.Workspace, unavailable: () => void) {
  const streaming = data.session.mode === 'dsh'
  const streams = useRef(new Map<string, StreamAttempt>())
  const epoch = useRef(0)
  const mounted = useRef(false)
  const [state, set] = useState(() => initial(data))
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => {
    const running = streams.current
    function visibilityChanged() {
      if (document.hidden) set(discardPreviews)
      else set(current => ({...current, views:current.views.map(row =>
        row.thread && (!row.pending || row.failure) && row.thread.messages.some(m => m.selectable || m.draft)
          ? {...row,thread:undefined} : row)}))
    }
    document.addEventListener('visibilitychange', visibilityChanged)
    return () => {
      document.removeEventListener('visibilitychange', visibilityChanged)
      cancelAll(running)
    }
  }, [])
  const [query, search] = useState('')
  const view = state.views.find(item => item.key === state.active) ?? blank('')
  const employee = data.employees.find(item => item.id === view.employeeId)
  const canConsult = view.accessVersion !== null && consultationVersion(employee) === view.accessVersion
  const {id, key, thread, loadError, pending, failure} = view
  const clarify = failure instanceof api.ApiError && failure.code === 'KNOWLEDGE_AMBIGUOUS'
  const scopes = clarify ? failure.scopes : undefined
  const choice = clarify ? failure.choice : undefined
  const terminal = failure instanceof api.ApiError &&
    ['ANSWER_FAILED', 'ANSWER_TIMEOUT', 'CONTEXT_CHANGED', 'REQUEST_FAILED', 'CANCELLED'].includes(failure.code)
  const dateChange = failure instanceof api.ApiError ? failure.dateChange : undefined
  const canEdit = terminal || clarify
  const editing = view.editDraft !== undefined
  const writing = view.writing
  const draft = view.editDraft ?? writing?.text ?? view.draft
  const messages = thread?.messages ?? []
  const originals = messages.flatMap((item,i) => {
    const ref = selectable(item)
    return ref ? [{ref, round: i/2 + 1, text: item.text}] : []
  })
  const versions = new Map<string,DraftVersion>()
  for (const item of messages) if (item.draft && validVersion(item,messages)) versions.set(item.draft.draft,item.draft)
  const selected = originals.filter(row => writing?.sources.some(r =>
    r.turn === row.ref.turn && r.revision === row.ref.revision))
  const target = writing?.target
  const stale = !!writing && (selected.length !== writing.sources.length ||
    !!target && versions.get(target.draft)?.revision !== target.revision)
  const replaced = writing && target && (!sameSources(target.sources, writing.sources) ||
    messages.slice(messages.findIndex(m => m.id === target.revision + '-a') + 1).some(m => selectable(m)))
  const intent: DraftIntent | undefined = !writing || stale || !selected.length ? undefined :
    !target ? {v:1, action:'create', sources:writing.sources} :
    replaced ? {v:1, action:'replace', draft:target.draft, revision:target.revision, sources:writing.sources} :
    {v:1, action:'revise', draft:target.draft, revision:target.revision}

  function compose(next?: Writing) {
    if (!canConsult || !isCurrent() || pending || !thread) return
    set(current => current.locked || current.version !== state.version || current.active !== key ? current :
      change(current,key,{writing:next}))
  }
  function select(ref: DraftSource) {
    if (stale || !originals.some(row => row.ref.turn === ref.turn && row.ref.revision === ref.revision)) return
    const sources = writing?.sources ?? []
    if (sources.length >= 6 || sources.some(r => r.turn === ref.turn)) return
    compose({text:'', ...writing, sources:[...sources,ref], notice:undefined})
  }
  function continueDraft(version: DraftVersion) {
    if (versions.get(version.draft) !== version) return
    compose({text:'',target:version,sources:version.sources.map(({turn,revision}) => ({turn,revision}))})
  }
  const hasNewDraft = state.views.some(item => item.employeeId === view.employeeId && isNewDraft(item) && item.draft.length > 0)
  const inNewDraft = isNewDraft(view)
  const loading = Boolean(id && !thread && !loadError && (!pending || failure))

  function isCurrent() {
    return mounted.current && epoch.current === state.version
  }

  function lostAccess(target = view) {
    if (!isCurrent()) return
    set(current => ({...current, views: current.views.filter(row => target.accessVersion === undefined
      ? row.key !== target.key : row.employeeId !== target.employeeId || row.accessVersion !== target.accessVersion)}))
    unavailable()
  }

  useEffect(() => {
    if (!canConsult || !loading || !id || state.locked) return
    let cancelled = false
    const receive = (patch: Partial<View>) => {
      if (!cancelled && isCurrent()) set(current => current.version === state.version ? change(current, key, patch) : current)
    }
    api.thread(id).then(thread => {
      if (cancelled) return
      if (thread.id !== id || thread.employeeId !== view.employeeId) lostAccess()
      else receive({thread})
    }, error => {
      if (cancelled) return
      if (error instanceof api.ApiError && error.code === 'NOT_FOUND') lostAccess()
      else receive({loadError: error})
    })
    return () => { cancelled = true }
  }, [canConsult, loading, id, key, state.version, state.locked])

  function start(employeeId: string) {
    search('')
    const selected = data.employees.find(item => item.id === employeeId)
    set(current => {
      const fresh = blank(employeeId, selected && consultationVersion(selected))
      const views = current.views.some(item => item.key === fresh.key) ? current.views : [...current.views, fresh]
      return discardPreviews({...current, views, active: fresh.key})
    })
  }

  function ask(check = false, confirmed = false) {
    if (!check && (writing ? !confirmed || !intent : confirmed)) return
    if (streams.current.has(key)) return
    if (!isCurrent() || state.locked || !canConsult || !employee || loading || loadError || modelFailure(failure) ||
      (check ? !failure || !pending || editing || canEdit : (pending && !editing) || !draft.trim() || draft.length > 4000)) return
    const expectedAccessVersion = view.accessVersion
    if (check && pending?.expectedAccessVersion !== expectedAccessVersion) return
    const question: Question = check && pending ? {...pending} : {employeeId: view.employeeId, text: draft.trim(), requestId: crypto.randomUUID(),
      ...(intent && {draft:intent}), ...(id ? {conversationId: id} : {}), ...(expectedAccessVersion && {expectedAccessVersion})}
    const fresh = inNewDraft
    const target: View = {...view, key: fresh ? pendingKey(question) : key,
      pending: question, checking: check, preview: streaming && !check ? '' : undefined, title: id ? view.title : question.text.slice(0, 56),
      draft: writing ? view.draft : '', editDraft: undefined, failure: undefined}
    set(current => {
      const other = current.views.filter(item => item.key !== key)
      if (fresh) other.push(blank(view.employeeId, expectedAccessVersion))
      return {...current, active: target.key, views: [target, ...other]}
    })
    const stream = streaming || check ? {controller: new AbortController(), question} : undefined
    if (stream) streams.current.set(target.key, stream)
    const cancelled = () => stream && (stream.controller.signal.aborted || streams.current.get(target.key) !== stream)
    const receive = (attempt: Question, patch: Partial<View>) => mounted.current && set(current => {
      if (current.locked || !current.views.some(item => item.key === target.key && item.pending === attempt)) return current
      // An access refresh can discover the server-assigned chat before this
      // request finishes. The saved chat can already contain newer local input.
      const duplicate = patch.id && current.views.find(row => row.id === patch.id && row.key !== target.key)
      if (!duplicate) return change(current, target.key, current.version === state.version ? patch
        : {...patch, thread: undefined, failure:clearChoices(patch.failure)})
      return {...current, active: current.active === target.key ? duplicate.key : current.active,
        views: current.views.filter(row => row.key !== target.key)}
    })

    async function execute(attempt: Question): Promise<void> {
      const append = (text: string) => set(current => {
        const row = current.views.find(item => item.key === target.key)
        if (!isCurrent() || current.version !== state.version || current.active !== target.key ||
          row?.pending !== attempt || row.preview === undefined || stream?.controller.signal.aborted) return current
        return change(current, target.key, {preview: row.preview + text})
      })
      try {
        const thread = await (check && stream ? api.reconcile(attempt, stream.controller.signal)
          : stream ? api.streamTurn(attempt, stream.controller.signal, append) : api.send(attempt))
        if (attempt.draft && !check) {
          const result = thread.messages.at(-1)?.draft
          if (!result || !writing || !sameSources(result.sources,writing.sources) ||
            messages.some(m => m.id === result.revision + '-a')) throw new Error('拟稿版本或依据不符，请核对结果。')
        }
        if (!cancelled()) receive(attempt, {thread, id: thread.id, title: thread.title,
          pending: undefined, writing: undefined, checking: false, preview: undefined, failure: undefined})
      } catch (failure) {
        if (cancelled()) return
        if (failure instanceof api.ApiError && failure.code === 'NOT_FOUND') {
          lostAccess(target)
        } else if (attempt.draft && failure instanceof api.ApiError &&
          ['DRAFT_CHANGED','DRAFT_DISABLED','DRAFT_LIMIT','CONTEXT_CHANGED','REQUEST_FAILED','ANSWER_FAILED',
            'ANSWER_TIMEOUT','CANCELLED','KNOWLEDGE_AMBIGUOUS','INVALID_REQUEST'].includes(failure.code)) {
          const reset = ['DRAFT_CHANGED','DRAFT_DISABLED','CONTEXT_CHANGED'].includes(failure.code)
          receive(attempt, {pending:undefined, checking:false, preview:undefined, failure:undefined,
            ...(reset && {thread:undefined}),
            writing:{sources:[], ...(!reset && writing), text:attempt.text,
              notice:reset ? '稿件或权限已变化。请重新选择最新稿件或原话。' : failure.message}})
        } else receive(attempt, {
          checking: false, failure: failure instanceof Error ? failure : new Error('未能确认请求结果。'),
          preview: undefined,
        })
      }
    }
    void execute(question).finally(() => {
      if (stream && streams.current.get(target.key) === stream) streams.current.delete(target.key)
    })
  }

  function stop() {
    const stream = streams.current.get(key)
    if (!stream) return
    stream.controller.abort()
    streams.current.delete(key)
    set(current => current.views.some(row => row.key === key && row.pending)
      ? change(current, key, {pending: stream.question, preview: undefined, checking: false,
        failure: new Error(view.checking ? '已停止核对，结果尚未确认。可再次核对。'
          : '已停止接收，结果尚未确认。请核对原请求。')})
      : current)
  }

  function edit(value?: string) {
    if (!isCurrent() || !canConsult || !pending || !canEdit || editing) return
    let text = pending.text
    if (dateChange && value === dateChange.original) text = withChoice(text, '日期', value)
    else if (value && choice?.values.includes(value)) text = withChoice(text,choice.field,value)
    else if (value && scopes?.includes(value)) text = withScope(text,value)
    set(current => current.locked || current.version !== state.version || current.active !== key
      ? current : change(current, key, {editDraft: text}))
  }

  async function verify(item: Message, stop: AbortSignal) {
    if (!isCurrent() || !canConsult || !thread) return false
    try {
      const fresh = await api.thread(thread.id, stop)
      if (stop.aborted || !isCurrent()) return false
      if (fresh.id !== thread.id || fresh.employeeId !== view.employeeId) {
        lostAccess()
        return false
      }
      const response = fresh.messages.find(row => row.id === item.id && row.role === 'assistant')
      if (response && !response.redacted && response.text === item.text) return true
      set(current => current.version === state.version ? change(current, key, {thread: fresh}) : current)
    } catch (error) {
      if (stop.aborted || !isCurrent()) return false
      if (error instanceof api.ApiError && error.code === 'NOT_FOUND') {
        lostAccess()
        return false
      }
      set(current => current.version === state.version
        ? change(current, key, {thread: undefined, loadError: error as Error}) : current)
    }
    return false
  }

  function suspend() {
    const version = ++epoch.current
    cancelAll(streams.current)
    search('')
    set(current => ({...current, version, locked: true,
      views: current.views.filter(item => item.key === current.active || item.draft || item.writing || item.pending)
        .map(({key, id, employeeId, accessVersion, draft, writing, editDraft, pending, failure}) => ({
          key, id, employeeId, accessVersion, draft, writing, editDraft, pending, title: '',
          failure: pending ? clearChoices(failure) ?? new Error('访问权限已更新，原请求的结果尚未确认。') : undefined,
        })),
    }))
  }

  return {
    employee, view, query, search, loading, start, reconcile: () => ask(true), edit, draft, editing, hasNewDraft, inNewDraft, verify, suspend, stop,
    canConsult, version: state.version, discardedDraft: state.discardedDraft, refreshAccess: unavailable,
    generating: streaming && !view.checking && !!pending && !failure,
    clarify, scopes, choice, canEdit, dateChange,
    hidePreview: () => set(discardPreviews),
    history: state.views.filter(item => item.title && item.accessVersion !== null &&
      consultationVersion(data.employees.find(employee => employee.id === item.employeeId)) === item.accessVersion &&
      item.title.toLowerCase().includes(query.trim().toLowerCase())),
    open: (key: string) => set(current => current.active === key ? current : {...discardPreviews(current), active: key}),
    cancelEdit: () => set(current => change(current, key, {editDraft: undefined})),
    writeDraft: (text: string) => {
      if (!canConsult || !isCurrent()) return
      set(current => current.locked || current.version !== state.version || current.active !== key
        ? current : change(current, key, editing ? {editDraft: text} : writing ? {writing:{...writing,text}} : {draft: text}))
    },
    originals, selected, versions, stale, intent, select, continueDraft,
    remove: (turn:string) => writing && compose({...writing,sources:writing.sources.filter(r => r.turn !== turn),notice:undefined}),
    exitWriting: () => compose(),
    send: () => ask(), submitDraft: () => ask(false,true),
    reload: () => set(current => change(current, key, {loadError: undefined})),
    resume: (next: api.Workspace) => set(current => restore(current, next)),
    invalidate: () => {
      const version = ++epoch.current
      cancelAll(streams.current)
      set(current => ({...current, version,
        views: current.views.map(item => ({...item, thread: undefined, loadError: undefined, preview: undefined, checking: false,
          failure: (streaming || item.checking) && item.pending && !item.failure ? new Error('知识已更新，请核对原请求。') : clearChoices(item.failure),
        }))}))
    },
  }
}

export type Conversations = ReturnType<typeof useConversations>
