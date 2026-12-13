import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { request } from 'node:https'
import { isAbsolute } from 'node:path'
import { PrivateInbox, type Incoming, type Reply } from './index.ts'
import type { Directory } from '../identity/index.ts'
import type { WorkspacePort } from '../http.ts'
import type { PostgresState } from '../postgres/state.ts'

// 一个中继进程只连接一个获准组织。外部系统账号、发送人、房间和 HR 均来自运维审核的静态绑定。
type Room = { channel: string; accountId: string; senderId: string; chatId: string }
type Binding = Room & { role: 'hr'; userId: string; employeeId: string }
type Config = { organization: string; port: number; replyUrl: string; keyFile: string; bindings: Binding[] }
type Envelope = { head: IncomingMessage; raw: Buffer }
const decoder = new TextDecoder('utf-8', { fatal: true })
const now = () => Math.floor(Date.now() / 1000).toString()
const invalid = (): never => { throw new Error('私聊中继配置无效，请检查文件权限、密钥、固定地址和 HR 绑定。') }
const account = (s: unknown) => typeof s === 'string' && /^[a-z0-9_-]{1,48}$/.test(s)
const identifier = (s: unknown) => typeof s === 'string' && /^[a-zA-Z0-9_:.@+-]{1,160}$/.test(s)
const roomKey = (room: Room) => JSON.stringify([room.channel, room.accountId, room.chatId])
const roomFields = ['channel','accountId','senderId','chatId'] as const
function exact(obj: unknown, fields: string[]) {
  return !!obj && typeof obj === 'object' && !Array.isArray(obj) &&
    Object.keys(obj).length === fields.length && fields.every(k => Object.hasOwn(obj, k))
}

// 只接受本机受限普通文件。避免把密钥、配置路径或操作系统错误回显到服务日志。
function read(file: string, max: number) {
  try {
    if (typeof file !== 'string' || !isAbsolute(file)) return invalid()
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077 || stat.size > max || !stat.size) return invalid()
      return readFileSync(fd)
    } finally { closeSync(fd) }
  } catch { return invalid() }
}
function configAt(file: string) {
  try {
    const bytes = read(file, 128 * 1024)
    const config = JSON.parse(decoder.decode(bytes)) as Config
    if (!exact(config, ['organization','port','replyUrl','keyFile','bindings']) || !account(config.organization) ||
        !Number.isInteger(config.port) || config.port < 1024 || config.port > 65535 ||
        typeof config.replyUrl !== 'string' || !Array.isArray(config.bindings) ||
        !config.bindings.length || config.bindings.length > 500) return invalid()
    const endpoint = new URL(config.replyUrl)
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password ||
        /[?#\\\s]/.test(config.replyUrl) || endpoint.href !== config.replyUrl) return invalid()
    const secret = read(config.keyFile, 66)
    const hex = decoder.decode(secret)
    if (!/^[a-f0-9]{64}\n?$/.test(hex)) return invalid()
    const key = Buffer.from(hex.trim(), 'hex')
    const rooms = new Map<string, Binding>()
    for (const binding of config.bindings) {
      if (!exact(binding, [...roomFields, 'role','userId','employeeId']) || binding.role !== 'hr' ||
          !account(binding.userId) || !identifier(binding.employeeId) || !roomFields.every(k => identifier(binding[k])) ||
          rooms.has(roomKey(binding))) return invalid()
      rooms.set(roomKey(binding), binding)
    }
    // 变更或撤销获准清单后，原进程立即停止接受和发送。重启才采用新配置。
    let stale = false
    function current() {
      if (stale) return false
      try {
        if (read(file, 128 * 1024).equals(bytes) && read(config.keyFile, 66).equals(secret)) return true
      } catch { /* 文件撤销或权限变化 */ }
      stale = true
      return false
    }
    return { organization: config.organization, port: config.port, endpoint, key, rooms, current }
  } catch { return invalid() }
}

function mac(key: Buffer, direction: 'event' | 'reply' | 'receipt', stamp: string, nonce: string, raw: Buffer) {
  return createHmac('sha256', key).update('sispace-relay/1/' + direction + '\n' + stamp + '\n' + nonce + '\n')
    .update(raw).digest()
}

function signed({head, raw}: Envelope, key: Buffer, direction: 'event' | 'receipt') {
  const only = (name: string) => {
    const values = head.headersDistinct[name]
    return values?.length === 1 ? values[0] : ''
  }
  const stamp = only('x-relay-time')
  const nonce = only('x-relay-nonce')
  const signature = only('x-relay-signature')
  if (!/^\d{10}$/.test(stamp) || Math.abs(Date.now() - Number(stamp) * 1000) > 120000 ||
      !/^[a-f0-9]{32}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(signature) ||
      !timingSafeEqual(mac(key,direction,stamp,nonce,raw),Buffer.from(signature,'hex'))) return
  return {nonce, at: Number(stamp) * 1000}
}

async function receive(head: IncomingMessage, max: number) {
  if (head.headersDistinct['content-type']?.length !== 1 ||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(head.headers['content-type'] ?? '') ||
      head.headers['content-encoding'] !== undefined) return
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of head.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > max) return
    chunks.push(chunk)
  }
  if (head.complete && bytes) return { head, raw: Buffer.concat(chunks) }
}

async function deliver(message: Reply, config: ReturnType<typeof configAt>, closing: AbortSignal, current: () => boolean) {
  const {key, endpoint, organization} = config
  const {channel,accountId,senderId,chatId,inReplyTo,requestId,text} = message
  const raw = Buffer.from(JSON.stringify({organization,channel,accountId,senderId,chatId,inReplyTo,requestId,text}))
  const stamp = now()
  const nonce = randomBytes(16).toString('hex')
  const signal = AbortSignal.any([closing,AbortSignal.timeout(9000)])
  const unknown = { status: 'unknown' as const }
  if (!current()) return unknown
  // 独立 HTTPS 请求不跟随重定向、不使用全局代理。限时内只承认与本次请求完全匹配的签名回执。
  const response = await new Promise<IncomingMessage>((resolve,reject) => {
    const outbound = request(endpoint, {
      method:'POST', signal, agent:false, rejectUnauthorized:true,
      headers: {
        'content-type':'application/json','content-length':raw.length,
        'x-relay-time':stamp,'x-relay-nonce':nonce,'x-relay-signature':mac(key,'reply',stamp,nonce,raw).toString('hex'),
      },
    }, resolve)
    outbound.once('error',reject)
    outbound.end(raw)
  })
  try {
    if (response.statusCode !== 200) return unknown
    const packet = await receive(response,8192)
    if (!packet || signal.aborted || signed(packet,key,'receipt')?.nonce !== nonce) return unknown
    const ack = JSON.parse(decoder.decode(packet.raw))
    if (!exact(ack,['status','requestId','chatId','inReplyTo','receipt']) || ack.status !== 'sent' ||
        ack.chatId !== chatId || ack.inReplyTo !== inReplyTo || ack.requestId !== requestId ||
        !identifier(ack.receipt)) return unknown
    return { status:'sent' as const, receipt:String(ack.receipt) }
  } finally { response.destroy() }
}

export function relayFrom(env: NodeJS.ProcessEnv, directory: Directory, workspace: WorkspacePort, storage: () => PostgresState) {
  const file = env.SISPACE_RELAY_FILE
  if (file === undefined) return
  if (typeof directory.enabledVersion !== 'function' || typeof workspace.authorizeReply !== 'function' ||
      typeof workspace.revision !== 'function') return invalid()
  const config = configAt(file)
  const { organization, key, port, rooms } = config
  for (const {userId} of rooms.values()) {
    if (directory.enabledVersion({ tenantId: organization, userId }) === null) invalid()
  }
  const tenantId = directory.tenant(organization)
  const lifetime = new AbortController()
  let active = 0
  function event(unknownPacket: unknown): Incoming | null {
    const packet = unknownPacket as Envelope
    const attestation = signed(packet,key,'event')
    if (!attestation || !config.current()) return null
    const value = JSON.parse(decoder.decode(packet.raw))
    if (!exact(value,['organization',...roomFields,'kind','messageId','text']) ||
        value.organization !== organization || value.kind !== 'private' || !identifier(value.messageId) ||
        !roomFields.every(k => identifier(value[k])) || typeof value.text !== 'string') return null
    const bound = rooms.get(roomKey(value))
    if (!bound || bound.senderId !== value.senderId || !inbox.reserveNonce(attestation.nonce,attestation.at)) return null
    const {channel,accountId,senderId,chatId,employeeId} = bound
    return {kind:'private',tenantId,channel,accountId,senderId,chatId,employeeId,messageId:value.messageId,text:value.text}
  }
  const inbox = new PrivateInbox(storage(),workspace,{
    mode: 'relay',
    authority: {
      organization,
      enabledVersion: userId => directory.enabledVersion({tenantId:organization,userId}),
      authorizeReply: (actor, claim) => workspace.authorizeReply(actor,claim),
      current: () => !lifetime.signal.aborted && config.current(),
    },
    verify: event,
    resolveHR(route) {
      const bound = rooms.get(roomKey(route))
      if (lifetime.signal.aborted || !config.current() || !bound || bound.senderId !== route.senderId ||
          bound.employeeId !== route.employeeId || route.tenantId !== tenantId) return null
      return {tenantId,userId:bound.userId,role:'hr'}
    },
    reply: (message,current) => deliver(message,config,lifetime.signal,current),
  })
  async function processEvent(req: IncomingMessage, res: ServerResponse) {
    const respond = (code: number, status: string) => {
      res.writeHead(code, {'content-type':'application/json','cache-control':'no-store','connection':'close'})
      res.end(JSON.stringify({status}))
    }
    if (req.url !== '/v1/private' || req.method !== 'POST' || req.headersDistinct.host?.length !== 1 ||
        req.headers.host !== '127.0.0.1:' + port || req.headers.origin !== undefined) return respond(404,'denied')
    if (active >= 8) return respond(429,'busy')
    active++
    try {
      const packet = await receive(req,32768)
      if (!packet) return respond(400,'denied')
      const status = await inbox.receive(packet)
      respond(status === 'denied' ? 403 : status === 'busy' ? 409 : 200,status)
    } catch {
      if (!res.headersSent) respond(503,'review')
    } finally { active-- }
  }
  const server = createServer({requestTimeout:10000,headersTimeout:5000,maxHeaderSize:8192},
    (req,res) => { void processEvent(req,res) })
  server.maxConnections = 32
  const ready = new Promise<void>((resolve,reject) => {
    const fail = () => { close(); reject(new Error('私聊中继监听失败，请检查本机端口。')) }
    server.once('error',fail)
    server.listen(port,'127.0.0.1',() => {
      server.off('error',fail)
      if (lifetime.signal.aborted) return fail()
      resolve()
    })
  })
  function close() {
    if (lifetime.signal.aborted) return
    lifetime.abort()
    inbox.close()
    server.close()
    server.closeAllConnections()
  }
  return {ready,close}
}
