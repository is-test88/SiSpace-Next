import {isDeepStrictEqual} from 'node:util'
import type {IncomingHttpHeaders} from 'node:http'
import {Problem} from '../platform/validation.ts'

export const protocolVersion = '2025-11-25'
const requestId = {type:'string',pattern:'^[a-zA-Z0-9_-]{1,80}$'}
const tools = [
  {name:'employees',description:'查询当前凭据获准咨询的数字员工。', properties:{}},
  {name:'consult',description:'发起一次独立咨询，可能产生模型费用。重复请求须使用原 requestId。', properties:{
    requestId,employeeId:{type:'string'},text:{type:'string',minLength:1,maxLength:4000},
  }},
  {name:'result',description:'仅核对本客户端已经发起的一次咨询。', properties:{requestId}},
].map(({name,description,properties})=>({name,description,inputSchema:{
  type:'object',properties,required:Object.keys(properties),additionalProperties:false,
}}))

type Data = Record<string,unknown>
function object(data:unknown):data is Data {
  return !!data && typeof data === 'object' && !Array.isArray(data)
}

// Streamable HTTP, stateless POST / JSON only. No resources or server-initiated messages.
export async function mcp(headers:IncomingHttpHeaders,body:Data,invoke:(op:string,data:Data)=>Promise<unknown>,
  failureMessage:(error:unknown,op:string)=>string) {
  const accept = headers.accept?.split(',').map(s=>s.trim().split(';')[0].toLowerCase())
  if (!accept?.includes('application/json') || !accept.includes('text/event-stream'))
    throw new Problem(406,'ACCEPT','缺少 MCP 响应类型。')
  const {method,id,params} = body
  const version = headers['mcp-protocol-version']
  if ((method!=='initialize'||version!==undefined) && version!==protocolVersion)
    throw new Problem(400,'PROTOCOL','不支持的 MCP 版本。')
  const legalId = typeof id==='string' || (typeof id==='number' && Number.isSafeInteger(id))
  const error = (code:number,message:string) => ({
    status:code===-32600?400:200,value:{jsonrpc:'2.0',id:legalId?id:null,error:{code,message}},
  })
  const ok = (result:unknown)=>({status:200,value:{jsonrpc:'2.0',id,result}})
  if (body.jsonrpc!=='2.0' || typeof method!=='string' || body.result!==undefined || body.error!==undefined)
    return error(-32600,'Invalid Request')
  if (id===undefined && method.startsWith('notifications/')) return {status:202,value:undefined}
  if (!legalId) return error(-32600,'Invalid Request')
  if (params!==undefined && !object(params)) return error(-32602,'Invalid params')
  if (method==='initialize') {
    if (!params || typeof params.protocolVersion!=='string' || !object(params.capabilities) || !object(params.clientInfo))
      return error(-32602,'Invalid params')
    return ok({protocolVersion,capabilities:{tools:{}},serverInfo:{name:'sispace-next',version:'0.1.0-dev'}})
  }
  if (method==='ping') return ok({})
  if (method==='tools/list') return ok({tools})
  if (method!=='tools/call') return error(-32601,'Method not found')
  if (!params || typeof params.name!=='string' || !tools.some(t=>t.name===params.name) ||
      (params.arguments!==undefined && !object(params.arguments))) return error(-32602,'Invalid params')
  try {
    const result = await invoke(params.name,params.arguments??{})
    return ok({content:[{type:'text',text:JSON.stringify(result)}]})
  } catch (error) {
    return ok({isError:true,content:[{type:'text',text:failureMessage(error,params.name)}]})
  }
}

// 本机验收只核对本服务声明的协议子集，绝不试调 consult 或 result。
export async function checkMcp(employeeId:string, post:(message:Data)=>Promise<unknown>) {
  async function rpc(id:number,method:string,params:Data) {
    const reply=await post({jsonrpc:'2.0',id,method,params})
    if (!object(reply) || reply.jsonrpc!=='2.0' || reply.id!==id || 'error' in reply ||
        !object(reply.result)) throw Error()
    return reply.result
  }
  const init=await rpc(1,'initialize',{protocolVersion,capabilities:{},clientInfo:{name:'sispace-cli',version:'1'}})
  if (init.protocolVersion!==protocolVersion || !object(init.capabilities) || !object(init.capabilities.tools) ||
      !object(init.serverInfo) || init.serverInfo.name!=='sispace-next') throw Error()
  await post({jsonrpc:'2.0',method:'notifications/initialized'})
  const list=await rpc(2,'tools/list',{})
  const advertised=list.tools
  if (!Array.isArray(advertised) || advertised.length!==tools.length ||
      tools.some(({name,inputSchema})=>!advertised.some(item=>
        object(item) && item.name===name && isDeepStrictEqual(item.inputSchema,inputSchema)))) throw Error()
  const result=await rpc(3,'tools/call',{name:'employees',arguments:{}})
  if ((result.isError!==undefined && result.isError!==false) || !Array.isArray(result.content) ||
      result.content.length!==1 || result.content[0]?.type!=='text' || typeof result.content[0].text!=='string') throw Error()
  const data:unknown=JSON.parse(result.content[0].text)
  if (!object(data) || !Array.isArray(data.employees) ||
      !data.employees.every(item=>object(item) && typeof item.id==='string' && typeof item.name==='string')) throw Error()
  return data.employees.some(item=>item.id===employeeId)
}
