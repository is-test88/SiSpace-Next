import { actionGrant, checkAction, type ActionAccess } from './features.ts'
import type { ModelCatalog } from './gateway/index.ts'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { bundle } from './assets.ts'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { authenticate, cookieValue, enterpriseName, publicOrigin, sessionCookie, type Enterprise } from './identity/gateway.ts'
import type { Directory } from './identity/index.ts'
import { preview as parsePreview } from './knowledge/parse.ts'
import { localActor } from './local.ts'
import { ScopeChoice } from './platform/evidence.ts'
import { ConsultationDateChanged, Problem, validDateChange } from './platform/validation.ts'
import type {DraftIntent,MaterialVersion,PublicationIntent,SaveDraft} from './contracts.ts'
import type { PgWorkspace } from './postgres/index.ts'

const limit = 128 * 1024
function reject(): never {
  throw new Problem(403, 'FORBIDDEN', '请求来源或校验信息无效，请刷新页面。')
}
function bad(): never {
  throw new Problem(400, 'INVALID_REQUEST', '请检查请求字段和 JSON 格式。')
}
function json(res: ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(data))
}

function problemFor(error: unknown) {
  return error instanceof Problem ? error : new Problem(500, 'INTERNAL', '服务暂时不可用，请稍后重试。')
}

function startStream(res: ServerResponse) {
  if (res.headersSent) return
  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'X-Accel-Buffering': 'no',
    'Cache-Control': 'no-store, no-transform',
  })
}

function fields(req: IncomingMessage, allowed: string[]): Promise<Record<string, string>>
function fields(req: IncomingMessage, allowed: string[], flag: 'shared'): Promise<{userId: string; shared: boolean}>
function fields(req: IncomingMessage, allowed: string[], flag: 'employee'): Promise<{
  name: string; instructions: string; welcome?: string; starters?: string[]; modelId?: string; profileVersion?: string
}>
function fields(req: IncomingMessage, allowed: string[], flag: 'document'): Promise<Record<string, string>>
function fields(req: IncomingMessage, allowed: string[], flag: 'feature'): Promise<Record<string, unknown>>
async function fields(req: IncomingMessage, allowed: string[], flag?: string): Promise<unknown> {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) {
    throw new Problem(415, 'JSON_REQUIRED', '此操作需要 JSON 格式。')
  }
  // Accept a 2 MiB file encoded as base64 only on the file parsing routes.
  const maximum = flag === 'document' ? 3 * 1024 * 1024 : limit
  let length = 0
  const chunks: Buffer[] = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length
    if (length > maximum) {
      req.resume()
      throw new Problem(413, 'TOO_LARGE', '请求过大。')
    }
    chunks.push(chunk)
  }
  let data: unknown
  if (!length && !allowed.length) return {}
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  } catch { bad() }
  if (flag === 'feature') {
    if (!data || typeof data !== 'object' || Array.isArray(data)) bad()
    return data
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      Object.entries(data).some(([key, value]) => !allowed.includes(key) ||
        (flag === 'employee' && key === 'starters' ? (!Array.isArray(value) || !value.every(v => typeof v === 'string'))
          : flag === 'shared' && key === 'shared' ? typeof value !== 'boolean' : typeof value !== 'string'))) bad()
  return data
}

// 对外只暴露业务方法。临时体验数据只能由启动进程初始化。
export type WorkspacePort = Omit<PgWorkspace, 'seed' | 'shareEmployee' | 'unshareEmployee'>
export function createApp(workspace: WorkspacePort, mode: 'offline' | 'dsh', directory?: Directory, sso?: Enterprise,
  catalog?: ModelCatalog, healthy: () => boolean = () => true, lanSite?: URL, actionAccess?: ActionAccess) {
  const site = sso ? new URL(publicOrigin(sso.origin)) : lanSite
  if (sso && !directory) throw new Error('企业登录需要企业目录。')
  if (lanSite && (!directory || sso)) throw new Error('局域网试用需要独立口令团队。')
  function signedOut(): never {
    if (sso) throw new Problem(401, 'SSO_REQUIRED', '请通过企业账号登录。')
    throw new Problem(401, 'LOGIN_REQUIRED', '请重新登录团队工作台。')
  }
  const pages = bundle()
  const csrf = randomBytes(32).toString('hex')
  const cookie = 'sispace_next=' + randomBytes(32).toString('hex')

  async function route(req: IncomingMessage, res: ServerResponse) {
    const { headers, method } = req
    const host = site?.host ?? '127.0.0.1:' + req.socket.localPort
    const origin = site?.origin ?? 'http://' + host
    const path = req.url ?? ''
    const callback = path === '/auth/callback' || path.startsWith('/auth/callback?')
    const landing = path === '/' || (sso && path === '/?sso=denied')
    const returning = sso && method === 'GET' && (callback || landing)
    if (headers.host !== host || (headers.origin && headers.origin !== origin) ||
        (!returning && headers['sec-fetch-site'] && !['same-origin', 'none'].includes(headers['sec-fetch-site']))) reject()
    if (method === 'GET' && path === '/healthz') return json(res, { ok: true })
    if (method === 'GET' && path === '/readyz') {
      try {
        if (healthy()) {
          const probe = {tenantId: 'startup', userId: 'check'}
          if (directory) directory.enabled(probe)
          await workspace.revision(directory?.subject(probe) ?? localActor)
          if (healthy()) return json(res, { ok: true })
        }
      } catch { /* 不把地址、账号或数据库信息传给探针 */ }
      return json(res, { ok: false }, 503)
    }
    if (sso && directory && method === 'GET' && (path === '/auth/login' || callback)) {
      return authenticate(sso, directory, path, headers.cookie, res)
    }
    const page = pages.get(landing ? '/index.html' : path)
    if (method === 'GET' && page) {
      res.writeHead(200, { 'Content-Type': page.type + '; charset=utf-8' })
      res.end(page.content)
      return
    }
    if (method !== 'GET' && headers.origin !== origin) reject()
    const name = sso ? enterpriseName : 'sispace_team_' + (lanSite?.port ?? req.socket.localPort)
    const cookies = headers.cookie?.split(/;\s*/) ?? []
    const secret = cookieValue(headers.cookie, name)
    const setTeamCookie = (value: string) => res.setHeader('Set-Cookie', sso ? sessionCookie(value) :
      name + '=' + value + '; Path=/api; HttpOnly; SameSite=Strict' + (value ? '' : '; Max-Age=0'))
    if (!sso && directory && method === 'POST' && path === '/api/login') {
      const { organization, username, password } = await fields(req, ['organization', 'username', 'password'])
      const next = await directory.login(organization, username, password)
      if (secret) directory.logout(secret)
      setTeamCookie(next)
      return json(res, { ok: true })
    }

    const session = directory?.session(secret)
    if (directory && !session) signedOut()
    const user = session && directory ? directory.subject(session.actor) : localActor
    const authorized = () => !directory || !!directory.session(secret)
    const verify = () => { if (!authorized()) signedOut() }
    const respond = (data: unknown, status = 200) => {
      // 请求等待数据库或运行器期间，用户可能已退出或被停用。
      verify()
      return json(res, data, status)
    }
    const read = async (allowed: string[]) => {
      const data = await fields(req, allowed)
      verify()
      return data
    }
    async function access() {
      const revision = await workspace.revision(user)
      const version = catalog?.manage?.version(user.tenantId)
      return { revision: version ? revision + '.' + version : revision, ...catalog?.available(user.tenantId) }
    }
    if (method === 'GET' && path === '/api/session') {
      if (!session) {
        res.setHeader('Set-Cookie', cookie + '; Path=/api; HttpOnly; SameSite=Strict')
        return json(res, { ...catalog?.available(user.tenantId), name: '本地工作区', mode, csrf, auth: 'local' })
      }
      return respond({
        ...await access(), name: session.name, mode, csrf: session.csrf, auth: sso ? 'oidc' : 'team',
        organization: session.actor.tenantId, userId: user.userId,
        ...(catalog?.manage && directory?.modelAdmin(session.actor) && { modelAdmin: true }),
      })
    }

    if (directory && session) {
      // 浏览器的 cookie 在标签页间共享，页内凭证必须与当前账号一致。
      if (headers['x-csrf-token'] !== session.csrf) {
        throw new Problem(403, 'SESSION_CHANGED', '登录身份已更换，请重新进入。')
      }
      if (method && method !== 'GET') {
        const actor = session.actor
        res.once('close', () => {
          try { directory.personal.record(actor,path,method,res.writableFinished ? res.statusCode : 499) }
          catch { console.error('未能保存个人操作记录。') }
        })
      }
      if (path === '/api/logout' && method === 'POST') {
        await read([])
        directory.logout(secret)
        setTeamCookie('')
        return json(res, { ok: true })
      }
      if (path === '/api/access' && method === 'GET') {
        return respond(await access())
      }
      directory.session(secret, true)
      const sharingAuthority = (target: string) => directory.sharingAuthority(session.actor, secret, target)
      const feature = path.match(/^\/api\/(workflows|collaboration|schedules|personal)(\/[^?#]*)?$/)
      if (feature && method && ['GET', 'POST', 'PATCH', 'DELETE'].includes(method)) {
        const service = directory[feature[1] as 'workflows' | 'collaboration' | 'schedules' | 'personal']
        const body = method === 'GET' ? {} : await fields(req, [], 'feature')
        verify()
        const stop = new AbortController()
        const disconnected = () => stop.abort()
        res.once('close', disconnected)
        try {
          if (res.destroyed) return
          const operator = Object.freeze({ ...user, kind: 'operator' as const })
          if (method === 'POST' && path === '/api/workflows/reconcile')
            return respond(await checkAction(actionAccess, operator, body, verify))
          const result = await service.handle({ method, path: feature[2] ?? '', body,
            directory, workspace, actor: session.actor, user, verify, authorized, signal: stop.signal,
            ...(path === '/api/collaboration/approve' && { sharingAuthority }) })
          if (res.destroyed) return
          if (result && typeof result === 'object' && method === 'GET' && path === '/api/workflows' && actionGrant(actionAccess, operator))
            return respond({ ...result, canReconcile: true })
          return respond(result)
        } finally {
          res.off('close', disconnected)
        }
      }
      const management = catalog?.manage
      const model = path.match(/^\/api\/models(?:\/([a-z][a-z0-9_-]{0,47})(\/probe)?)?$/)
      if (management && model) {
        function check() {
          verify()
          if (!directory!.modelAdmin(session!.actor)) throw new Problem(403, 'FORBIDDEN', '需要本组织的模型管理权限。')
        }
        check()
        const [, id, probe] = model
        if (!id && method === 'GET') return respond(management.panel(user.tenantId))
        if (!id || method !== 'POST') bad()
        const { action, version, requestId } = await read(probe ? ['requestId', 'version'] : ['action', 'version'])
        check()
        if (!version) bad()
        if (!probe) return respond(management.change(user.tenantId, user.userId, id, action, version))
        const stop = new AbortController()
        const disconnect = () => stop.abort()
        res.once('close', disconnect)
        try {
          if (res.destroyed) return
          return respond(await management.probe(user.tenantId, user.userId, id, version, requestId,
            AbortSignal.any([stop.signal, AbortSignal.timeout(85_000)]), check))
        } finally {
          res.off('close', disconnect)
        }
      }
      const share = path.match(/^\/api\/employees\/([a-f0-9-]+)\/sharing$/)
      if (share && method === 'GET') {
        const members = new Set(await workspace.members(user, share[1]))
        const people = directory.people(session.actor).map(p => ({ ...p, shared: members.has(p.userId) }))
        return respond({ people })
      }
      if (share && method === 'POST') {
        const { userId, shared } = await fields(req, ['userId', 'shared'], 'shared')
        verify()
        if (!userId || typeof shared !== 'boolean') bad()
        await workspace.changeSharing(user, share[1], shared, sharingAuthority(userId))
        return respond({ ok: true })
      }
    } else {
      if (!cookies.includes(cookie)) throw new Problem(401, 'SESSION_REQUIRED', '会话已失效，请刷新页面。')
      if (method !== 'GET' && headers['x-csrf-token'] !== csrf) reject()
    }
    if (path === '/api/employees' && method === 'GET') return respond(await workspace.employees(user))
    if (path === '/api/conversations' && method === 'GET') return respond(await workspace.conversations(user))
    const conversation = path.match(/^\/api\/conversations\/([a-f0-9-]+)$/)
    if (conversation && method === 'GET') return respond(await workspace.history(user, conversation[1]))
    const employee = path.match(/^\/api\/employees\/([a-f0-9-]+)$/)
    if ((method === 'POST' && path === '/api/employees') || (method === 'PATCH' && employee)) {
      const allowed = ['name', 'instructions', 'welcome', 'starters']
      if (catalog) allowed.push('modelId')
      if (employee) allowed.push('profileVersion')
      const { modelId, profileVersion, ...profile } = await fields(req, allowed, 'employee')
      verify()
      const details = { ...profile,
        ...(catalog && (!employee || modelId !== undefined) && { modelId: catalog.select(user.tenantId, modelId) }),
      }
      return employee
        ? respond(await workspace.updateEmployee(user, employee[1], details, profileVersion))
        : respond(await workspace.createEmployee(user, details), 201)
    }
    if (path === '/api/attachments' && method === 'POST') {
      const {employeeId, filename, base64} = await fields(req,['employeeId','filename','base64'],'document')
      verify()
      const binding = await workspace.scheduleBinding(user,employeeId)
      verify()
      const stop = new AbortController()
      const disconnect = () => stop.abort()
      res.once('close',disconnect)
      try {
        if (res.destroyed) return
        const preview = await parsePreview(filename,base64,stop.signal)
        if (res.destroyed) return
        if (binding !== await workspace.scheduleBinding(user,employeeId)) reject()
        return respond({sections:preview.sections})
      } finally { res.off('close',disconnect) }
    }
    const proposal = path.match(/^\/api\/employees\/([a-f0-9-]+)\/knowledge\/([a-f0-9-]+)\/proposals$/)
    if (proposal && method === 'POST') {
      const [, employeeId, sourceId] = proposal
      await workspace.verifyOwner(user,employeeId)
      verify()
      const body = await fields(req,[],'feature')
      verify()
      const stop = new AbortController()
      const disconnect = () => stop.abort()
      res.once('close',disconnect)
      try {
        if (res.destroyed) return
        const result = await workspace.proposeGraph(user,employeeId,sourceId,mode,body,authorized,stop.signal)
        if (!res.destroyed) return respond(result)
      } finally { res.off('close',disconnect) }
      return
    }
    function authority() {
      verify()
      if (!session || !directory) return
      const version=directory.enabledVersion(session.actor)
      if (!version) signedOut()
      return {organization:session.actor.tenantId,version,verify}
    }
    function requireDraft(value:unknown) {
      if (value!=='draft') throw new Problem(409,'PUBLICATION_REQUIRED','请刷新知识库，保存草稿并核对后再发布。')
    }
    function keys(input:Record<string,unknown>,allowed:string[]) {
      if (Object.keys(input).some(k=>!allowed.includes(k))) bad()
    }
    function base(input:unknown):MaterialVersion {
      if (!input || typeof input!=='object' || Array.isArray(input)) bad()
      const value=input as Record<string,unknown>
      keys(value,['id','generation','revision'])
      if (typeof value.id!=='string' || !Number.isSafeInteger(value.generation) || !Number.isSafeInteger(value.revision)) bad()
      return input as MaterialVersion
    }
    const manage=path.match(/^\/api\/employees\/([a-f0-9-]+)\/knowledge\/(library|draft|trial|discard|publish|receipt)$/)
    if (manage) {
      const [,employee,operation]=manage
      if (operation==='library' && method==='GET') return respond(await workspace.library(user,employee,authority()))
      if (method!=='POST') bad()
      await workspace.verifyOwner(user,employee)
      const data=await fields(req,[],'feature')
      const account=authority()
      if (operation==='draft') {
        keys(data,['base','kind','classification','graph','version'])
        if (!['classification','annotation','restore'].includes(String(data.kind))) bad()
        base(data.base)
        if (data.kind==='restore' && !Number.isSafeInteger(data.version)) bad()
        return respond({state:'draft',base:await workspace.saveDraft(user,employee,data as SaveDraft,account)})
      }
      if (operation==='trial') {
        keys(data,['base','question'])
        if (typeof data.question!=='string') bad()
        return respond(await workspace.trial(user,employee,base(data.base),data.question,account))
      }
      if (operation==='discard') {
        await workspace.discardDraft(user,employee,base(data),account)
        return respond({state:'discarded'})
      }
      keys(data,['id','generation','revision','action','token','key','confirmed','expanded'])
      base({id:data.id,generation:data.generation,revision:data.revision})
      if (data.action!=='publish' && operation!=='receipt') bad()
      return respond(await workspace.publication(user,employee,data as PublicationIntent,operation==='receipt',account))
    }
    const write=path.match(/^\/api\/employees\/([a-f0-9-]+)\/knowledge(?:\/(preview|import|([a-f0-9-]+)(?:\/(replace|graph))?))?$/)
    if (write) {
      const [,employee,operation,source,suffix]=write
      if (!operation && method==='GET') return respond(await workspace.knowledge(user,employee))
      await workspace.verifyOwner(user,employee)
      verify()
      if (method==='DELETE' && source && !suffix) {
        const data=await fields(req,[],'feature')
        if (data.action!=='withdraw') throw new Problem(409,'PUBLICATION_REQUIRED','请重新核对撤回对象和影响。')
        keys(data,['action','id','generation','revision','key','confirmed'])
        base({id:data.id,generation:data.generation,revision:data.revision})
        if (source!==data.id) bad()
        return respond(await workspace.publication(user,employee,data as PublicationIntent,false,authority()))
      }
      if (method!==(source && !suffix ? 'PATCH' : 'POST')) bad()
      const preview=operation==='preview'
      const file=preview || operation==='import' || suffix==='replace'
      const graph=suffix==='graph'
      const data=graph ? await fields(req,[],'feature') : file ?
        await fields(req,preview ? ['filename','base64'] : ['filename','base64','title','intent','base'],'document') :
        await read(['title','content','intent','base'])
      verify()
      let parsed
      if (file) {
        const stop=new AbortController()
        const disconnect=()=>stop.abort()
        res.once('close',disconnect)
        try {
          if (res.destroyed) return
          const payload=data as Record<string,string>
          parsed=await parsePreview(payload.filename,payload.base64,stop.signal)
          if (res.destroyed) return
          verify()
          if (preview) return respond(parsed)
        } finally {res.off('close',disconnect)}
      }
      requireDraft(data.intent)
      if (graph) keys(data,['intent','base','graph'])
      let target:MaterialVersion|undefined
      if (source) {
        let raw
        try {raw=JSON.parse(String(data.base))} catch {bad()}
        target=base(raw)
        if (source!==target.id) bad()
      } else if (data.base!==undefined) bad()
      const input:SaveDraft=graph ? {kind:'annotation',base:target,graph:data.graph} : parsed ?
        {kind:'file',base:target,title:data.title as string,sections:parsed.sections} :
        {kind:'manual',base:target,title:data.title as string,content:data.content as string}
      return respond({state:'draft',base:await workspace.saveDraft(user,employee,input,authority())})
    }
    if (method === 'POST' && (path === '/api/turns' || path === '/api/turns/stream' || path === '/api/turns/receipt')) {
      const data = await fields(req, [], 'feature')
      verify()
      keys(data,['requestId','employeeId','conversationId','text','expectedAccessVersion','draft'])
      if (Object.entries(data).some(([k,v]) => k !== 'draft' && typeof v !== 'string')) bad()
      const {requestId,employeeId,conversationId,text,expectedAccessVersion} = data as Record<string,string>
      // 浏览器不能占用私聊或排程的请求键。
      if (!requestId?.trim() || requestId.length > 124) bad()
      const input = { requestId: 'web:' + requestId, employeeId, conversationId, text,
        ...(Object.hasOwn(data,'draft') && {draft:data.draft as DraftIntent}),
        ...(expectedAccessVersion !== undefined && { expectedAccessVersion }) }
      if (path === '/api/turns/receipt') return respond(await workspace.reconcile(user, input))
      const stop = new AbortController()
      const disconnect = () => stop.abort()
      res.once('close', disconnect)
      if (res.destroyed) return disconnect()
      try {
        if (path === '/api/turns') return respond(await workspace.turn(user, input, authorized))
        const thread = await workspace.turn(user, input, authorized, {
          signal: stop.signal,
          async onText(delta) {
            stop.signal.throwIfAborted()
            verify()
            startStream(res)
            if (!res.write(JSON.stringify({ type: 'delta', text: delta }) + '\n')) {
              await once(res, 'drain', { signal: stop.signal })
            }
          },
        })
        stop.signal.throwIfAborted()
        verify()
        // Replayed requests can legitimately have no deltas. Only a full, committed
        // and re-authorized thread has a terminal success frame.
        startStream(res)
        res.end(JSON.stringify({ type: 'done', thread }) + '\n')
      } catch (error) {
        if (res.destroyed) return
        // 候选只来自本次授权的原文。仅对尚未开始生成的私聊返回，并再次核对登录状态。
        if (!res.headersSent && error instanceof ScopeChoice) {
          const {code, message, scopes, choice} = error
          return respond({error:{code,message,scopes,choice}},error.status)
        }
        const problem = problemFor(error)
        const {code, message} = problem
        const detail = problem instanceof ConsultationDateChanged && validDateChange(problem.dateChange) && authorized()
          ? {code, message, dateChange: problem.dateChange} : {code, message}
        if (!res.headersSent) return respond({error: detail}, problem.status)
        res.end(JSON.stringify({type: 'error', error: detail}) + '\n')
      } finally {
        res.off('close', disconnect)
      }
      return
    }
    throw new Problem(404, 'NOT_FOUND', '未找到该资源。')
  }

  return createServer({ requestTimeout: 15_000, headersTimeout: 8_000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'")
    void route(req, res).catch(error => {
      if (res.headersSent) return res.end()
      const problem = problemFor(error)
      json(res, { error: { code: problem.code, message: problem.message } }, problem.status)
    })
  })
}
