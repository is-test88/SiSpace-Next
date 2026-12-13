import {request} from 'node:http'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import { lanOrigin, publicOrigin } from '../identity/gateway.ts'

// 仅访问容器自身。Host 取自已配置的站点，直接向回环地址发送，不查 DNS。
export async function ready(directory: string, port = 4317) {
  const config = JSON.parse(readFileSync(join(directory,'enterprise.json'), 'utf8'))
  return readyHost(new URL(publicOrigin(config.SISPACE_PUBLIC_ORIGIN)).host, port)
}

function readyHost(host: string, port: number) {
  return new Promise<boolean>(resolve => {
    const req = request({hostname:'127.0.0.1', port, path:'/readyz', headers:{host}, agent:false}, res => {
      let body = ''
      res.on('error',()=>resolve(false))
      res.on('data', piece => { body += piece; if (body.length>100) req.destroy() })
      res.on('end',()=>resolve(res.statusCode === 200 && body.trim() === '{"ok":true}'))
    })
    req.on('error',()=>resolve(false))
    req.setTimeout(6500,()=>req.destroy())
    req.end()
  })
}
if (import.meta.main) {
  try {
    const ok = process.argv[2] === '--lan'
      ? await readyHost(lanOrigin(process.env.SISPACE_LAN_ORIGIN).host, 4317)
      : await ready(process.env.CREDENTIALS_DIRECTORY || '/run/sispace')
    process.exitCode = ok ? 0 : 1
  }
  catch { process.exitCode = 1 }
}
