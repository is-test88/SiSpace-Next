import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { report } from '../scripts/dsh-versions.ts'

const sdk = '@deepseek-ai/dsh-sdk-jsonrpc-server'
const cli = '@deepseek-ai/dsh'
const session = '@deepseek-ai/dsh-session-data'
const cordis = '@deepseek-ai/cordis'
const current = '1.0.0-alpha.9'
const pins = { [sdk]: current, [session]: current, [cordis]: '4.2.0' }
const info = (versions: string[]) => ({ versions, 'dist-tags': { latest: versions[0] } })
const data = {
  [cli]: info(['0.1.0', '1.0.0-rc.1']),
  [sdk]: info(['0.0.1-rc.5', current, '1.0.0-alpha.10', '1.0.0-rc.1']),
  [session]: info([current, '1.0.0-alpha.10']),
  [cordis]: info(['4.2.0']),
}

test('检查全部直接依赖的版本交集，区分标签、数字序号和缺包', () => {
  const result = report(pins, data)
  assert.equal(result.newestCommon, '1.0.0-alpha.10')
  assert.equal(result.newestCommonStable, null)
  assert.equal(result.newerCommonAvailable, true)
  assert.deepEqual(result.missingAtNewest, [session])
  assert.notEqual(result.cliTags.latest, result.sdkTags.latest)
})

test('正式版高于同版本预览，后续开发版与正式版分列', () => {
  const future = [current, '1.0.0', '1.0.0-rc.12', '1.0.1-alpha.1', '2.0.0-stage']
  const result = report(pins, { ...data, [sdk]: info(future), [session]: info(future) })
  assert.equal(result.newestCommonStable, '1.0.0')
  assert.equal(result.newestCommon, '1.0.1-alpha.1')
  assert.deepEqual(result.otherFormats, ['2.0.0-stage'])
})

test('注册表响应缺失、版本撤回或本地锁定混用时，禁止误报已最新', () => {
  assert.throws(() => report(pins, { ...data, [session]: info([]) }))
  assert.throws(() => report(pins, { ...data, [sdk]: info(['1.0.0']) }))
  assert.throws(() => report({ ...pins, [sdk]: 'latest' }, data))
})

test('运行器依赖隔离，混版、未知许可、异常下载地址、摘要缺失及浮动版本均被阻止', async t => {
  const source = new URL('../runtime/official/', import.meta.url)
  const cwd = await mkdtemp(join(tmpdir(), 'sispace-verify-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  await Promise.all(['pin.mjs', 'package.json', 'package-lock.json'].map(
    name => cp(new URL(name, source), join(cwd, name))))
  const run = (...args: string[]) => execFileSync(process.execPath, ['pin.mjs', ...args], { cwd, stdio: 'pipe' })
  const file = join(cwd, 'package-lock.json')
  const lock = JSON.parse(await readFile(file, 'utf8'))
  const transitive = Object.keys(lock.packages).find(k =>
    k.startsWith('node_modules/@deepseek-ai/dsh-') && !Object.hasOwn(lock.packages[''].dependencies, k.slice(13)))!
  assert.ok(transitive)
  run()
  for (const change of [{ version: '0.0.0' }, { integrity: 'sha512-' },
    { license: 'UNKNOWN' }, { resolved: 'https://registry.npmjs.org.invalid/pkg' }]) {
    const copy = structuredClone(lock)
    Object.assign(copy.packages[transitive], change)
    await writeFile(file, JSON.stringify(copy))
    assert.throws(() => run())
  }
  await writeFile(file, JSON.stringify(lock))
  assert.throws(() => run('latest', '4.2.0'))
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), lock)
})
