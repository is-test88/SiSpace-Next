import { runtimeFor } from '../gateway/index.ts'

// Explicit administrator command. Never runs during install, start or tests with live configuration.
async function main() {
  const [organization = 'local', modelId, ...extra] = process.argv.slice(2)
  if (extra.length || !/^[a-z0-9_-]{1,48}$/.test(organization)) throw Error()
  const { mode, answer, catalog } = runtimeFor(process.env)
  if (mode === 'offline') {
    console.error('当前未配置模型，未发起请求。请检查模型连接说明。')
    process.exitCode = 2
    return
  }
  const started = performance.now()
  let first: number | undefined
  let chunks = 0
  let preview = ''
  const reply = await answer({
    employee: { id: 'probe', modelId: catalog!.select(organization, modelId), name: '连接测试', instructions: '仅复述用户指定的短句。' },
    history: [], sources: [], text: '请只回答“连接正常”。',
  }, {
    tenantId: organization, signal: AbortSignal.timeout(85_000),
    onText: async text => {
      first ??= performance.now() - started
      chunks++
      preview += text
    },
  })
  if (!(reply.text.trim()) || (chunks && preview !== reply.text)) throw Error()
  console.log(JSON.stringify({
    connected: true, streaming: chunks > 0, chunks,
    firstTextMs: first === undefined ? null : Math.round(first),
    totalMs: Math.round(performance.now() - started), characters: Array.from(reply.text).length,
  }))
}

main().catch(() => {
  console.error('连接验证失败，请检查运行器安装、模型标识、网关协议、凭据权限和超时设置。')
  process.exitCode = 1
})
