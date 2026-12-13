import {createHash, randomUUID} from 'node:crypto'
import {createServer, type IncomingMessage} from 'node:http'
import type {Directory} from '../identity/index.ts'
import type {WorkspacePort} from '../http.ts'
import {field, missing, Problem} from '../platform/validation.ts'
import {clients, portNumber, requestMessages, type Client} from './config.ts'
import {mcp} from './mcp.ts'
import type {PostgresState} from '../postgres/state.ts'

const hash = (s:string) => createHash('sha256').update(s).digest('hex')
type Params = Record<string,unknown>
type Entry = {
  key: string; credential: string; employee: string; binding: string; fingerprint: string
  chat: string | null; answer: string | null; state: string; started: number
}
function reject(status=400, code='INVALID_INTEGRATION'): never {
  throw new Problem(status,code,'无法处理该请求。')
}
function failure(error:unknown, op?:string) {
  const status = error instanceof Problem ? error.status : 503
  const code = error instanceof Problem ? error.code : undefined
  let message: string = requestMessages.endpoint
  if (status === 401) message = requestMessages.credential
  else if (code === 'RECONCILE_INTEGRATION' && status === 404) message = requestMessages.unavailable
  else if (code === 'RECONCILE_INTEGRATION') message = requestMessages.lookup
  else if (code === 'INITIAL_MODEL_UNAVAILABLE') message = requestMessages.modelUnavailable
  else if (code === 'INTEGRATION_KEY_CONFLICT') message = requestMessages.conflict
  else if (code === 'ACCEPT' || code === 'PROTOCOL') message = requestMessages.protocol
  else if ([400,413,415].includes(status)) message = requestMessages.input
  else if (status === 404 && op === 'result') message = requestMessages.unavailable
  else if ((status === 403 || status === 404) && op === 'consult') message = requestMessages.employee
  else if (status === 429) message = requestMessages.limit
  else if (status >= 500 || status === 409) {
    if (op === 'employees') message = requestMessages.employees
    else message = requestMessages.lookup
  }
  return {status,message}
}
function keys(data:Params, allowed:string[]) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).some(k => !allowed.includes(k))) reject()
}
async function json(req:IncomingMessage): Promise<Params> {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) reject(415)
  const chunks:Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    size += chunk.length
    if (size > 32*1024) {req.resume(); reject(413)}
    chunks.push(chunk)
  }
  try {
    const parsed = JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(chunks)))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch { /* 仅返回通用错误 */ }
  reject()
}
function requestKey(value: unknown) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(value)) reject()
  return value
}
// Never return a full thread. Users may later continue these chats privately.
function bridge(db:PostgresState, workspace:WorkspacePort, directory:Directory,
  client:Client, authorized:()=>boolean, signal:AbortSignal) {
  const actor = directory.subject(client.actor)
  // 请求键属于稳定的客户端和账号，结果读取权只属于提交时的凭据。
  const scope = hash(JSON.stringify([client.id,actor.tenantId,actor.userId]))
  const verify = () => { if (!authorized()) reject(401) }
  function reconcile(error:unknown):never {
    reject(error instanceof Problem ? error.status : 503,'RECONCILE_INTEGRATION')
  }
  const get = (key:string) => db.prepare('SELECT * FROM calls WHERE scope=$1 AND key=$2').get(scope,key) as Entry|undefined
  async function binding(employee:string) {
    verify()
    if (!client.employees.includes(employee)) missing()
    const token = await workspace.scheduleBinding(actor,employee)
    verify()
    return token
  }
  async function result(key:string) {
    const row = get(key)
    if (!row || row.credential !== client.tokenSha256 || row.binding !== await binding(row.employee)) missing()
    if (!row.chat || !row.answer) return {requestId:key,
      status:row.state === 'pending' && row.started + 130000 > Date.now() ? 'pending' : 'review'}
    const before = await workspace.revision(actor)
    const thread = await workspace.history(actor,row.chat)
    const answer = thread.messages.find(m => m.id === row.answer && m.role === 'assistant')
    if (thread.employeeId !== row.employee || !answer || row.binding !== await binding(row.employee)) missing()
    if (before !== await workspace.revision(actor)) reject(409)
    verify()
    if (answer.redacted) return {requestId:key,status:'withdrawn'}
    return {requestId:key,status:'done',text:answer.text}
  }
  async function ask(data:Params) {
    keys(data,['requestId','employeeId','text'])
    const key = requestKey(data.requestId)
    const employee = field(data.employeeId,'员工',80)
    const text = field(data.text,'问题',4000)
    const stamp = await binding(employee).catch(error => {
      // 此时尚未查重，只能说明本次未登记，无法判断原标识的历史。
      if (error instanceof Problem && error.status === 409 && error.code === 'MODEL_UNAVAILABLE') {
        verify()
        reject(409,'INITIAL_MODEL_UNAVAILABLE')
      }
      throw error
    })
    verify()
    const fingerprint = hash(JSON.stringify([employee,text]))
    const existing = db.write(() => {
      const old = get(key)
      if (old) {
        if (old.credential !== client.tokenSha256 || old.fingerprint !== fingerprint || stamp !== old.binding)
          reject(409,'INTEGRATION_KEY_CONFLICT')
        return true
      }
      const recent = db.prepare(`SELECT COUNT(*) AS n FROM calls WHERE scope=$1 AND started>=$2`)
        .get(scope,Date.now()-60000)!
      const pending = db.prepare(`SELECT COUNT(*) AS n FROM calls WHERE scope=$1 AND started>=$2 AND state='pending'`)
        .get(scope,Date.now()-130000)!
      if (Number(recent.n)>=10 || Number(pending.n)>=2) reject(429)
      db.prepare(`INSERT INTO calls(scope,key,credential,employee,binding,fingerprint,state,started) VALUES($1,$2,$3,$4,$5,$6,'pending',$7)`)
        .run(scope,key,client.tokenSha256,employee,stamp,fingerprint,Date.now())
      return false
    })
    if (!existing) {
      try {
        const thread = await workspace.turn(actor,{requestId:'external-'+randomUUID(),employeeId:employee,text},
          authorized,{signal},stamp)
        const answer = thread.messages[1]
        if (thread.employeeId !== employee || !answer || answer.role !== 'assistant' || thread.messages.length !== 2) reject(409)
        db.prepare("UPDATE calls SET state='done',chat=$1,answer=$2 WHERE scope=$3 AND key=$4")
          .run(thread.id,answer.id,scope,key)
      } catch (error) {
        db.prepare("UPDATE calls SET state='review' WHERE scope=$1 AND key=$2").run(scope,key)
        reconcile(error)
      }
    }
    return result(key).catch(reconcile)
  }
  return async (op:string,data:Params) => {
    verify()
    switch (op) {
      case 'employees': {
        keys(data,[])
        const before = await workspace.revision(actor)
        const candidates = (await workspace.employees(actor)).filter(e => client.employees.includes(e.id))
        const employees:{id:string;name:string}[] = []
        for (const {id,name} of candidates) {
          try { await binding(id); employees.push({id,name}) }
          catch (e) { if (!(e instanceof Problem) || ![404,409,403].includes(e.status)) throw e }
        }
        if (before !== await workspace.revision(actor)) reject(409)
        verify()
        return {employees}
      }
      case 'consult': return ask(data)
      case 'result': keys(data,['requestId']); return result(requestKey(data.requestId))
      default: missing()
    }
  }
}

export function integrationsFrom(env:NodeJS.ProcessEnv,directory:Directory,workspace:WorkspacePort,storage:() => PostgresState) {
  const file = env.SISPACE_INTEGRATIONS_FILE ?? ''
  if (env.SISPACE_INTEGRATIONS_FILE === undefined && env.SISPACE_INTEGRATIONS_PORT === undefined) return
  if (!file) throw Error('开放接口缺少独立授权文件。')
  const port = portNumber(env.SISPACE_INTEGRATIONS_PORT)
  clients(file)
  const db = storage()
  const controller = new AbortController()
  const pending = new Set<Promise<void>>()
  const listener = createServer({maxHeaderSize:4096,requestTimeout:12000,headersTimeout:5000}, (req,res) => {
    let operation: string | undefined
    const respond = (status:number,value?:unknown) => {
      if (res.destroyed) return
      res.writeHead(status,{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
        'Content-Type':'application/json; charset=utf-8',...(status === 401 && {'WWW-Authenticate':'Bearer'})})
      res.end(value === undefined ? undefined : JSON.stringify(value))
    }
    async function route() {
      const {headers,headersDistinct,method,url} = req
      if (headers.host !== '127.0.0.1:'+port || headers.origin !== undefined || headers.cookie !== undefined ||
          headers['sec-fetch-site'] !== undefined || headersDistinct.host?.length !== 1) reject(403)
      const token = /^Bearer ([a-zA-Z0-9_-]{43})$/.exec(headers.authorization ?? '')
      if (!token || headersDistinct.authorization?.length !== 1) reject(401)
      const digest = hash(token[1])
      const config = clients(file)
      const client = config.find(c => c.tokenSha256 === digest)
      if (!client) reject(401)
      const fixed = JSON.stringify(client)
      function authorized() {
        try {
          return !controller.signal.aborted && !!client && directory.enabled(client.actor) &&
            client.expires > Date.now() && clients(file).some(c => c.tokenSha256 === digest && JSON.stringify(c) === fixed)
        } catch { return false }
      }
      if (!authorized()) reject(401)
      const execute = bridge(db,workspace,directory,client,authorized,controller.signal)
      let status = 200
      let value:unknown
      if (url === '/mcp' && client.mcp) {
        if (method !== 'POST') {res.setHeader('Allow','POST'); reject(405)}
        const result = await mcp(headers,await json(req),execute,(error,op)=>failure(error,op).message)
        value = result.value
        status = result.status
      } else if (url === '/v1/employees' && method === 'GET') {
        operation = 'employees'
        value = await execute(operation,{})
      } else if (url === '/v1/consultations' && method === 'POST') {
        operation = 'consult'
        value = await execute(operation,await json(req))
      } else {
        const match = /^\/v1\/consultations\/([a-zA-Z0-9_-]{1,80})$/.exec(url ?? '')
        if (!match || method !== 'GET') missing()
        operation = 'result'
        value = await execute(operation,{requestId:match[1]})
      }
      if (!authorized()) reject(401)
      respond(status,value)
    }
    const job = route().catch(error => {
      const info = failure(error,operation)
      respond(info.status,{error:info})
    }).finally(()=>pending.delete(job))
    pending.add(job)
  })
  listener.maxConnections = 64
  listener.setTimeout(145000)
  const ready = new Promise<void>((resolve,rejectStart)=>{
    listener.once('error',()=>{controller.abort();db.close();rejectStart(Error('开放接口端口不可用。'))})
    listener.listen(port,'127.0.0.1',resolve)
  })
  return {ready,async close() {
    if (controller.signal.aborted) return
    controller.abort()
    listener.close()
    listener.closeAllConnections()
    await Promise.allSettled(pending)
    db.close()
  }}
}
