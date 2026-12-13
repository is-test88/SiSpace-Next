import type { ServerResponse } from 'node:http'
import { isIPv4 } from 'node:net'
import type { Directory } from './index.ts'
import type { OidcBroker } from './oidc.ts'

export type Enterprise = {
  origin: string
  issuer: string
  broker: Pick<OidcBroker, 'begin' | 'finish'>
}

export function publicOrigin(raw: string) {
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.origin !== raw) throw new Error('须提供规范的 HTTPS 站点来源。')
  return url.origin
}

export function lanOrigin(raw: string | undefined) {
  const url = URL.parse(raw ?? '')
  if (url && url.protocol === 'http:' && url.origin === raw && url.port && isIPv4(url.hostname)) {
    const [first, second] = url.hostname.split('.').map(Number)
    if (first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168)) return url
  }
  throw new Error('局域网来源须填写私有 IPv4 和非默认 HTTP 端口，例如 http://10.0.0.10:58828。')
}

export function cookieValue(raw: string | undefined, name: string) {
  const pairs = raw?.split(/;\s*/).filter(x => x.startsWith(name + '=')) ?? []
  return pairs.length === 1 ? pairs[0].slice(name.length + 1) : ''
}

const attributes = '; Path=/; HttpOnly; Secure; SameSite=Lax'
const binding = '__Host-sispace_auth'
export const enterpriseName = '__Host-sispace_session'
export const sessionCookie = (value: string) =>
  enterpriseName + '=' + value + attributes + (value ? '' : '; Max-Age=0')

export async function authenticate(sso: Enterprise, directory: Directory, path: string,
  rawCookie: string | undefined, res: ServerResponse) {
  const cookies = [binding + '=' + attributes + '; Max-Age=0']
  let target = '/?sso=denied'
  try {
    if (path === '/auth/login') {
      const start = await sso.broker.begin()
      if (new URL(start.url).protocol !== 'https:' || !/^[A-Za-z0-9_-]{1,256}$/.test(start.binding)) throw Error()
      cookies[0] = binding + '=' + start.binding + attributes + '; Max-Age=300'
      target = start.url
    } else {
      const proof = cookieValue(rawCookie, binding)
      if (!proof) throw Error()
      const result = await sso.broker.finish(sso.origin + path, proof)
      if (result.issuer !== sso.issuer) throw Error()
      const next = directory.loginFederated(result.issuer, result.subject)
      const previous = cookieValue(rawCookie, enterpriseName)
      if (previous) directory.logout(previous)
      cookies.push(sessionCookie(next))
      target = '/'
    }
  } catch {
    // 不把授权码、令牌、身份信息或上游异常写入响应或日志。
  }
  res.writeHead(303, { Location: target, 'Set-Cookie': cookies })
  res.end()
}
