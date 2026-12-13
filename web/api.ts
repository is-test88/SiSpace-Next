import {scopeChoiceLimit, type Choice, type Fact} from '../knowledge/ontology.ts'
import {validDateChange} from '../platform/validation.ts'
import {parseQuery} from '../knowledge/policy.ts'
import {matches, readTurn, sameSources, validVersion} from './stream.ts'
import type {Library,MaterialVersion,PublicationIntent,PublicationResult,Trial,SaveDraft,Conversation, DateChange, Employee, ModelChoice, ModelPanel, Question, Source, Thread, TurnReceipt} from '../contracts.ts'

export type {ManagedModel, ModelPanel} from '../contracts.ts'
export type Session = {
  name: string
  mode: 'offline' | 'dsh'
  csrf: string
  auth?: 'local' | 'team' | 'oidc'
  organization?: string
  userId?: string
  revision?: string
  modelAdmin?: boolean
  models?: ModelChoice[]
  defaultModelId?: string
}
export function isTeam(session: Session) {
  return session.auth === 'team' || session.auth === 'oidc'
}

// 内网 HTTP 下可能没有 randomUUID，仍用浏览器的安全随机源生成 UUID v4。
export function ensureRequestIds(web: Crypto) {
  if (typeof web.randomUUID === 'function') return
  web.randomUUID = () => {
    const bytes = web.getRandomValues(new Uint8Array(16))
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2,'0')).join('')
    return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`
  }
}

export type Person = {userId: string; name: string; shared: boolean}
export type Workspace = {
  session: Session
  employees: Employee[]
  conversations: Conversation[]
}

// Each request is bound to the session that started it, even after fetch resolves.
let binding = {controller: new AbortController(), csrf: '', expired: () => {}}

export function clearSession(expired = () => {}) {
  binding.controller.abort()
  binding = {controller: new AbortController(), csrf: '', expired}
}

export class ApiError extends Error {
  readonly code: string
  readonly status?: number
  readonly scopes?: string[]
  readonly choice?: Choice

  readonly dateChange?: DateChange

  constructor(message: string, code: string, scopes?: unknown, choice?: unknown, dateChange?: unknown, status?: number) {
    super(code === 'CONTEXT_CHANGED' ? '咨询依据已变化，请核对后再提问。' : message)
    if (code === 'CONTEXT_CHANGED' && validDateChange(dateChange)) {
      this.dateChange = dateChange
      this.message = '已过北京时间零点，本次回答未完成。请选择按哪一天的资料重新提问。'
    }
    this.code = code
    this.status = status
    if (code === 'KNOWLEDGE_AMBIGUOUS' && Array.isArray(scopes) && scopes.length <= scopeChoiceLimit &&
        scopes.every(s => typeof s === 'string' && s.length >= 2 && s.length <= 40 && !/[【】]/u.test(s))) {
      this.scopes = scopes
    }
    if (code === 'KNOWLEDGE_AMBIGUOUS' && choice && typeof choice === 'object' &&
      'field' in choice && 'values' in choice) {
      const {field,values} = choice
      if ((field === '地区' || field === '主体' || field === '人员' || field === '实体') &&
        Array.isArray(values) && values.length <= scopeChoiceLimit && values.every(value =>
          typeof value === 'string' && value.trim() && value.length <= 48 && !/[【】\p{Cc}\p{Cf}]/u.test(value))) {
        this.choice = {field,values}
      }
    }
  }
}

export function needsLogin(error: unknown) {
  return error instanceof ApiError && ['SSO_REQUIRED', 'UNAUTHENTICATED', 'LOGIN_REQUIRED', 'SESSION_CHANGED'].includes(error.code)
}

async function exchange(path: string, method: string, input?: unknown, token = binding.csrf, stop?: AbortSignal) {
  const {controller, expired} = binding
  const headers: Record<string, string> = {}
  const guarded = path !== '/session' && path !== '/login'
  if (guarded) {
    if (!token) throw new ApiError('请重新登录', 'LOGIN_REQUIRED')
    headers['X-CSRF-Token'] = token
  }
  if (method !== 'GET') headers['Content-Type'] = 'application/json'
  const extra = path === '/access' ? AbortSignal.timeout(10000) : stop
  const signal = extra ? AbortSignal.any([controller.signal, extra]) : controller.signal
  let response: Response
  try {
    response = await fetch('/api' + path, {
      method, cache: 'no-store', signal, headers,
      body: input === undefined ? undefined : JSON.stringify(input),
    })
  } catch {
    signal.throwIfAborted()
    if (path === '/turns' || path === '/turns/receipt') {
      throw new Error('连接中断，回答结果未确认。请在网络恢复后核对结果。')
    }
    throw new Error('无法连接服务，请检查网络后重试')
  }
  signal.throwIfAborted()
  function reject(error: ApiError): never {
    signal.throwIfAborted()
    if (guarded && (response.status === 401 || needsLogin(error))) {
      clearSession()
      expired()
    }
    throw error
  }
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    const error = body?.error
    const dateChange = response.status === 409 && (path === '/turns' || path === '/turns/stream') &&
      typeof error?.message === 'string' && !parseQuery((input as Question).text).filters.日期 ? error.dateChange : undefined
    reject(new ApiError(error?.message || '请求失败，请稍后重试', error?.code, error?.scopes, error?.choice, dateChange, response.status))
  }
  return {response, signal, reject}
}

export async function request<T>(path: string, method = 'GET', input?: unknown, token = binding.csrf, stop?: AbortSignal): Promise<T> {
  const {response, signal} = await exchange(path, method, input, token, stop)
  const body = await response.json().catch(() => null)
  signal.throwIfAborted()
  if (body === null) throw new Error('没有收到完整响应，请稍后重试')
  return body as T
}

export async function reconcile(question: Question, stop: AbortSignal) {
  const timeout = AbortSignal.timeout(10000)
  const {response, signal} = await exchange('/turns/receipt', 'POST', question, binding.csrf,
    AbortSignal.any([stop, timeout])).catch(error => {
      if (timeout.aborted) throw new Error('核对超时，请稍后再次核对或联系负责人核实。')
      throw error
    })
  const result: TurnReceipt = await response.json().catch(() => null)
  if (signal.aborted) throw new Error('核对中断，回答结果未确认。请稍后再次核对或联系负责人核实。')
  if (result?.state === 'completed' && matches(result.thread, question)) {
    if (!question.draft) return result.thread
    // Draft receipts end at the original version. Never roll the view back over a later edit.
    const current = await exchange('/conversations/' + encodeURIComponent(result.thread.id), 'GET', undefined, binding.csrf, signal)
    const latest: Thread = await current.response.json()
    signal.throwIfAborted()
    const saved = result.thread.messages.at(-1)!.draft!
    if (latest.id !== result.thread.id || latest.employeeId !== question.employeeId ||
      !latest.messages.some(m => m.draft?.draft === saved.draft && m.draft.revision === saved.revision &&
        validVersion(m,latest.messages) && sameSources(saved.sources,m.draft.sources)))
      throw new ApiError('原稿已失效，请重新核对。', 'DRAFT_CHANGED')
    return latest
  }
  if (result && Object.keys(result).length === 1) {
    if (result.state === 'failed') throw new ApiError('已确认本次回答未完成。编辑后可重新发送。', 'REQUEST_FAILED')
    if (result.state === 'running') throw new Error('原问题仍在处理中，请稍后再核对。')
    if (result.state === 'missing') throw new Error('暂未查到原请求，请稍后再核对。如仍无记录，请联系负责人核实。')
  }
  throw new Error('未能确认结果，请稍后再次核对或联系负责人核实。')
}

export async function streamTurn(question: Question, stop: AbortSignal, append: (delta: string) => void) {
  try {
    const {response, signal, reject} = await exchange('/turns/stream', 'POST', question, binding.csrf, stop)
    const final = await readTurn(response, question, signal, append)
    signal.throwIfAborted()
    if ('error' in final) return reject(new ApiError(final.error.message, final.error.code, undefined, undefined,
      parseQuery(question.text).filters.日期 ? undefined : final.error.dateChange))
    return final.thread
  } catch (error) {
    if (error instanceof ApiError) throw error
    throw new Error(stop.aborted
      ? '已停止接收，结果尚未确认。请核对原请求。'
      : '回复中断，结果尚未确认。请核对原请求。')
  }
}

export async function initialize(expired?: (session: Session) => void): Promise<Workspace> {
  clearSession()
  const scope = binding
  const session = await request<Session>('/session')
  scope.controller.signal.throwIfAborted()
  scope.csrf = session.csrf
  scope.expired = () => expired?.(session)
  return readWorkspace(session)
}

export async function readWorkspace(session: Session): Promise<Workspace> {
  if (session.csrf !== binding.csrf) throw new ApiError('会话已变更', 'SESSION_CHANGED')
  const [employees, conversations] = await Promise.all([
    request<Employee[]>('/employees'),
    request<Conversation[]>('/conversations'),
  ])
  return {session, employees, conversations}
}

export function thread(id: string, stop?: AbortSignal) {
  return request<Thread>('/conversations/' + encodeURIComponent(id), 'GET', undefined, binding.csrf, stop)
}

export async function send(question: Question) {
  const thread = await request<Thread>('/turns', 'POST', question)
  if (!matches(thread, question)) throw new Error('未收到完整回答，请核对结果。')
  return thread
}

export function saveEmployee(input: Pick<Employee, 'name' | 'instructions' | 'modelId' | 'welcome' | 'starters' | 'profileVersion'>, id?: string) {
  if (!id) return request<Employee>('/employees', 'POST', input)
  return request<Employee>('/employees/' + encodeURIComponent(id), 'PATCH', input)
}

function knowledge(id: string) {
  return '/employees/' + encodeURIComponent(id) + '/knowledge'
}

export function listSources(id: string) {
  return request<Source[]>(knowledge(id))
}

export function loadLibrary(id:string) {
  return request<Library>(knowledge(id)+'/library')
}
type DraftSaved={state:'draft';base:MaterialVersion}
export function addSource(id: string, source: Pick<Source, 'title' | 'content'>) {
  return request<DraftSaved>(knowledge(id), 'POST', {...source,intent:'draft'})
}
export function saveDraft(id:string, change:SaveDraft) {
  return request<DraftSaved>(knowledge(id)+'/draft','POST',change)
}
export function discard(id:string,base:MaterialVersion) {
  return request(knowledge(id)+'/discard','POST',base)
}
export function trial(id:string,base:MaterialVersion,question:string) {
  return request<Trial>(knowledge(id)+'/trial','POST',{base,question})
}
export async function publication(id:string,intent:PublicationIntent,lookup=false) {
  const withdraw=intent.action==='withdraw' && !lookup
  const path=lookup?'receipt':withdraw?encodeURIComponent(intent.id):'publish'
  const result=await request<PublicationResult>(knowledge(id)+'/'+path,withdraw?'DELETE':'POST',intent)
  if (!(result.committed===null && lookup || Number.isInteger(result.committed)) ||
      !Number.isInteger(result.generation) || !(result.current===null || Number.isInteger(result.current)))
    throw Error('回执不完整，请核对原请求。')
  return result
}

export function login(organization: string, username: string, password: string) {
  return request<{ok: true}>('/login', 'POST', {organization, username, password})
}

// Immediately detach all other requests. Only a logout retry retains the previous token.
export function beginLogout() {
  const previous = binding.csrf
  clearSession()
  return () => request<{ok: true}>('/logout', 'POST', {}, previous)
}

export function access() {
  return request<{revision: string; models?: ModelChoice[]; defaultModelId?: string}>('/access')
}

function sharing(id: string) {
  return '/employees/' + encodeURIComponent(id) + '/sharing'
}

export function listPeople(id: string) {
  return request<{people: Person[]}>(sharing(id))
}

export function setSharing(id: string, userId: string, shared: boolean) {
  return request<{ok: true}>(sharing(id), 'POST', {userId, shared})
}

export function previewDocument(id: string, filename: string, base64: string) {
  return request<{title: string; sections: string[]}>(knowledge(id) + '/preview', 'POST', {filename, base64})
}

export function saveGraph(id:string,base:MaterialVersion,facts:(Fact & {part:number})[]) {
  return request<DraftSaved>(knowledge(id)+'/'+encodeURIComponent(base.id)+'/graph','POST',
    {intent:'draft',base:JSON.stringify(base),graph:{version:1,confirmed:true,facts}})
}

export async function proposeGraph(id: string, source: string, mode: Session['mode'], requestId: string, stop: AbortSignal) {
  const {response,signal} = await exchange(knowledge(id) + '/' + encodeURIComponent(source) + '/proposals',
    'POST',{mode,confirmed:true,requestId},binding.csrf,stop)
  const data = await response.json().catch(() => null)
  signal.throwIfAborted()
  if (!Array.isArray(data?.facts)) throw new Error('未收到完整的提取结果，请手工标注。')
  return data.facts as Fact[]
}

export function reviseSource(id: string, previous: MaterialVersion, title: string, content: string) {
  return request<DraftSaved>(knowledge(id) + '/' + encodeURIComponent(previous.id), 'PATCH',
    {title,content,intent:'draft',base:JSON.stringify(previous)})
}

export function importDocument(id: string, filename: string, base64: string, title: string, previous?: MaterialVersion) {
  const route = previous ? '/' + encodeURIComponent(previous.id) + '/replace' : '/import'
  return request<DraftSaved>(knowledge(id) + route, 'POST', {filename,base64,title,intent:'draft',base:JSON.stringify(previous)})
}

export function listModels() {
  return request<ModelPanel>('/models')
}

export function changeModel(id: string, action: 'enable' | 'disable' | 'default', version: string) {
  return request<ModelPanel>('/models/' + encodeURIComponent(id), 'POST', {action, version})
}

export function probeModel(id: string, version: string) {
  return request<{totalMs: number; firstTextMs?: number}>('/models/' + encodeURIComponent(id) + '/probe',
    'POST', {version, requestId: crypto.randomUUID()})
}
