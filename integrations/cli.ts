import {randomBytes,createHash} from 'node:crypto'
import {writeFileSync} from 'node:fs'
import {request,type IncomingMessage} from 'node:http'
import {checkMcp,protocolVersion} from './mcp.ts'
import {isAbsolute} from 'node:path'
import {portNumber, privateFile, requestMessages} from './config.ts'

const safeMessages: readonly string[] = Object.values(requestMessages)

function fail(message:string) {
  console.error(message)
  process.exitCode=1
}

async function serverMessage(response:Response) {
  if (!response.body) return
  let size=0
  const chunks:Uint8Array[]=[]
  for await (const chunk of response.body) {
    size+=chunk.byteLength
    if (size>4096) return
    chunks.push(chunk)
  }
  const info = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.error
  if (info?.status===response.status && typeof info.message==='string' && safeMessages.includes(info.message))
    return info.message
}

async function verifyTarget(port:number,token:string,id:string) {
  const signal=AbortSignal.timeout(5000)
  let message='MCP 连接失败。请核对本机服务和端口后重新验收。'
  try {
    const available=await checkMcp(id,async body=>{
      // 独立直连，忽略环境代理，禁止跟随重定向。
      message='MCP 连接失败。请核对本机服务和端口后重新验收。'
      const response=await new Promise<IncomingMessage>((resolve,reject)=>{
        const req=request({host:'127.0.0.1',port,path:'/mcp',method:'POST',agent:false,signal,
          headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',
            Accept:'application/json, text/event-stream','MCP-Protocol-Version':protocolVersion}},resolve)
        req.on('error',reject)
        req.end(JSON.stringify(body))
      })
      try {
        const status=response.statusCode
        if (status===401) message='凭据未获接受。请联系管理员核对凭据、有效期和账号状态。'
        if (status===404) message='MCP 未启用或入口不可用。请联系管理员核对客户端的 MCP 开关和端口。'
        if (status!==('id' in body ? 200 : 202)) throw Error()
        message='MCP 响应不符合预期。请联系管理员核对协议版本、工具和员工查询状态。'
        const chunks:Buffer[]=[]
        let size=0
        for await (const chunk of response) {
          size+=chunk.length
          if (size>65536) throw Error()
          chunks.push(chunk)
        }
        if (status===202 && !size) return
        if (status!==200 || !/^application\/json(?:;|$)/i.test(response.headers['content-type']??'')) throw Error()
        return JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(chunks)))
      } finally { response.destroy() }
    })
    if (!available) return fail('目标员工不可用。请核对员工 ID，并联系管理员检查客户端范围和咨询授权。')
    console.log('MCP 只读验收通过。当前凭据可见目标员工。未发起咨询，未验证回答或外部 Agent。')
  } catch {
    fail(signal.aborted?'MCP 连接超时。请检查本机服务后重新验收。':message)
  }
}

async function run() {
  const [command, id, key, ...extra]=process.argv.slice(2)
  if (extra.length) throw Error()
  if (command==='token' && id && isAbsolute(id) && !key) {
    const secret=randomBytes(32).toString('base64url')
    writeFileSync(id,secret+'\n',{mode:0o600,flag:'wx'})
    console.log(createHash('sha256').update(secret).digest('hex'))
    return
  }
  const port=portNumber(process.env.SISPACE_INTEGRATIONS_PORT)
  const token=privateFile(process.env.SISPACE_INTEGRATION_TOKEN_FILE??'').trim()
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw Error()
  if (command==='check-mcp') {
    if (!id || key!==undefined || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id))
      return fail('请在 check-mcp 后仅填写目标员工的小写 UUID。')
    return verifyTarget(port,token,id)
  }
  let path:string
  let body:string|undefined
  if (command==='employees' && !id) path='/employees'
  else if (command==='result' && /^[A-Za-z0-9_-]{1,80}$/.test(id??'') && !key)
    path='/consultations/'+id
  else if (command==='consult' && id && key) {
    path='/consultations'
    const chunks:Buffer[]=[]
    let bytes=0
    for await (const chunk of process.stdin) {
      bytes+=chunk.length
      if (bytes>16000) throw Error()
      chunks.push(chunk)
    }
    body=JSON.stringify({employeeId:id,requestId:key,text:new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(chunks))})
  } else throw Error()
  const fallback = command==='employees' ? requestMessages.employees : requestMessages.lookup
  try {
    const response=await fetch('http://127.0.0.1:'+port+'/v1'+path,{
      method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(135000),body,
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    })
    if(!response.ok) {
      const message = await serverMessage(response).catch(()=>undefined)
      fail(message ?? (response.status===401 ? requestMessages.credential : fallback))
      return
    }
    console.log(JSON.stringify(await response.json()))
  } catch {
    fail(fallback)
  }
}
run().catch(()=>fail('请检查凭据文件、端口、命令和输入。'))
