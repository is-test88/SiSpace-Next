import {constants,openSync,fstatSync,closeSync,readFileSync} from 'node:fs'
import {isAbsolute} from 'node:path'
import type {Actor} from '../platform/validation.ts'

function invalid():never {throw Error('开放接口配置有误，请检查端口、文件权限、有效期及授权范围。')}
export type Client = {id:string;actor:Actor;tokenSha256:string;employees:string[];expires:number;mcp:boolean}

export const requestMessages = {
  input: '请求格式或输入有误。请检查命令和参数后再提交。',
  credential: '请联系管理员核对凭据和账号状态。已提交的咨询请用原标识查询。',
  endpoint: '请检查接入地址、请求方法和入口配置。',
  protocol: '请检查 MCP 协议版本和 Accept 请求头。',
  employee: '当前无法咨询该员工。请先查询可咨询员工。',
  unavailable: '当前无法读取该申请。请带原标识联系管理员核对权限和记录，勿换标识重发。',
  conflict: '该请求标识无法用于本次提交。请用原标识查询或联系管理员核对，勿换标识重发。',
  limit: '新咨询达到限额。请稍后使用原标识和相同参数提交。',
  modelUnavailable: '模型暂不可用，本次未登记。请联系负责人恢复模型。此前提交过或结果不明，请先用原标识查询，查不到请联系管理员，勿换标识重发。仅首次提交可在恢复后由本人确认，使用原标识和相同参数再提交。',
  lookup: '请用原标识查询结果。结果待核对或仍无法确认时，请联系管理员，勿换标识重发。',
  employees: '暂时无法读取员工列表。请稍后重新查询。',
} as const

export function privateFile(path:string) {
  if (!isAbsolute(path)) invalid()
  try {
    const fd = openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    try {
      const st=fstatSync(fd)
      if(!st.isFile() || st.nlink!==1 || st.size>65536 || (st.mode & 0o777)!==0o600 || st.uid!==process.getuid?.()) invalid()
      return readFileSync(fd,'utf8')
    } finally {closeSync(fd)}
  } catch {invalid()}
}
export function portNumber(value?:string) {
  if (!value || !/^[1-9]\d{3,4}$/.test(value) || Number(value)<1024 || Number(value)>65535) invalid()
  return Number(value)
}
export function clients(path:string):Client[] {
  try {
    const list = JSON.parse(privateFile(path))
    if (!Array.isArray(list) || list.length>100) invalid()
    const names = new Set<string>()
    const tokens = new Set<string>()
    return list.map(row=>{
      const {id,organization,username,tokenSha256,employees,expiresAt,mcp=false} = row
      const expires = Date.parse(expiresAt)
      if (Object.keys(row).some(k=>!['id','organization','username','tokenSha256','employees','expiresAt','mcp'].includes(k)) ||
          ![id,organization,username].every(v=>typeof v==='string' && /^[a-z0-9_-]{1,48}$/.test(v)) ||
          names.has(id) || tokens.has(tokenSha256) || typeof tokenSha256!=='string' || !/^[a-f0-9]{64}$/.test(tokenSha256) ||
          typeof expiresAt!=='string' || !Number.isFinite(expires) || new Date(expires).toISOString()!==expiresAt ||
          !Array.isArray(employees) || !employees.length || employees.length>50 || new Set(employees).size!==employees.length ||
          !employees.every(v=>typeof v==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v))
          || typeof mcp!=='boolean') invalid()
      names.add(id); tokens.add(tokenSha256)
      return {id,actor:{tenantId:organization,userId:username},tokenSha256,employees,expires,mcp}
    })
  } catch {invalid()}
}
