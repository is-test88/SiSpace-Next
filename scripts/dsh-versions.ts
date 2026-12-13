import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'

type Release = { versions: string[]; 'dist-tags': Record<string, string> }
const sdk = '@deepseek-ai/dsh-sdk-jsonrpc-server'
const cli = '@deepseek-ai/dsh'
const cordis = '@deepseek-ai/cordis'
const exact = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(alpha|beta|rc)\.(0|[1-9]\d*))?$/

// 与版本锁允许的渠道对齐。其他命名需人工审查，禁止把 stage 或开发快照误当正式版。
function order(v: string) {
  const [, a, b, c, channel, n] = v.match(exact)!
  return [BigInt(a), BigInt(b), BigInt(c), BigInt(['alpha', 'beta', 'rc', undefined].indexOf(channel)), BigInt(n ?? 0)]
}

function compare(a: string, b: string) {
  const left = order(a)
  const right = order(b)
  for (const [i, value] of left.entries()) if (value !== right[i]) return value > right[i] ? 1 : -1
  return 0
}

export function report(pins: Record<string, string>, data: Record<string, Release>) {
  const required = Object.keys(pins).filter(x => x.startsWith('@deepseek-ai/dsh-'))
  const all = [...required, cli, cordis]
  if (!exact.test(pins[sdk]) || !required.every(x => pins[x] === pins[sdk])) throw Error('DSH 版本不一致')
  for (const name of all) {
    const info = data[name]
    if (!Array.isArray(info?.versions) || !info.versions.length || !info['dist-tags'] ||
        !info.versions.every(v => typeof v === 'string')) throw Error('缺少有效版本数据 ' + name)
    if (name !== cli && !info.versions.includes(pins[name])) throw Error('已锁定版本无法从上游取得 ' + name)
  }
  const ordered = data[sdk].versions.filter(v => exact.test(v)).sort(compare).reverse()
  const missing = (version: string) => required.filter(name => !data[name].versions.includes(version))
  const common = ordered.filter(v => !missing(v).length)
  const candidate = common[0]
  const published = [...new Set([...data[cli].versions, ...ordered])].filter(v => exact.test(v)).sort(compare).at(-1)!
  return {
    current: pins[sdk], directPackages: required.length,
    newestPublished: published, missingAtNewest: missing(published),
    newestCommon: candidate, newestCommonStable: common.find(v => !v.includes('-')) ?? null,
    newerCommonAvailable: compare(candidate, pins[sdk]) > 0,
    cordis: { current: pins[cordis], tags: data[cordis]['dist-tags'] },
    cliTags: data[cli]['dist-tags'], sdkTags: data[sdk]['dist-tags'],
    otherFormats: [...new Set([...data[cli].versions, ...data[sdk].versions].filter(v => !exact.test(v)))],
  }
}

async function readRegistry(name: string): Promise<Release> {
  if (!/^@deepseek-ai\/(?:dsh(?:-[a-z0-9-]+)?|cordis)$/.test(name)) throw Error('只查询上游公开组件')
  try {
    const { stdout } = await promisify(execFile)('npm', ['view', name, 'versions', 'dist-tags',
      '--json', '--prefer-online', '--fetch-retries=1', '--registry=https://registry.npmjs.org/'],
    { timeout: 60_000 })
    const info = JSON.parse(stdout)
    if (typeof info.versions === 'string') info.versions = [info.versions]
    return info
  } catch { throw Error('上游查询失败，无法判定是否有更新 ' + name) }
}

if (import.meta.main) {
  const file = new URL('../runtime/official/package.json', import.meta.url)
  const { dependencies } = JSON.parse(await readFile(file, 'utf8'))
  const names = [...Object.keys(dependencies), cli]
  const results: Record<string, Release> = {}
  for (let i = 0; i < names.length; i += 4) {
    await Promise.all(names.slice(i, i + 4).map(async name => { results[name] = await readRegistry(name) }))
  }
  const summary = report(dependencies, results)
  console.log(JSON.stringify(summary, null, 2))
  if (process.argv.includes('--fail-on-update') &&
      (summary.newerCommonAvailable || summary.missingAtNewest.length > 0)) process.exitCode = 2
}
