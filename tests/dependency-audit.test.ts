import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'

const script = 'scripts/dependency-audit.mjs'
const official = 'runtime/official/'
const sdk = '@deepseek-ai/dsh-sdk-jsonrpc-server'

async function checkout(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), 'sispace-audit-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const files = ['', official].flatMap(prefix => [prefix + 'package.json', prefix + 'package-lock.json'])
  await Promise.all([script, ...files].map(file => cp(new URL('../' + file, import.meta.url), join(cwd, file))))
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' })
  const read = async (file: string) => JSON.parse(await readFile(join(cwd, file), 'utf8'))
  const write = (file: string, value: unknown) => writeFile(join(cwd, file), JSON.stringify(value))
  const reject = (reason: RegExp) => {
    const result = run()
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, reason)
  }
  return { run, read, write, reject }
}

test('无安装、无 Git 即能按路径清点两个锁文件，包括嵌套包与跨平台可选包', async t => {
  const { run, read, write } = await checkout(t)
  const result = run()
  assert.equal(result.status, 0, result.stderr)
  const { packages, ...header } = JSON.parse(result.stdout)
  const paths = new Map<string, unknown>()
  const counts = { production: 0, development: 0, runner: 0, total: 0 }
  for (const prefix of ['', official]) {
    const file = prefix + 'package-lock.json'
    const lock = await read(file)
    const { dependencies, devDependencies } = lock.packages['']
    for (const key of Object.keys(lock.packages).filter(Boolean)) {
      const name = key.split('node_modules/').at(-1)!
      const { version, license, resolved, integrity, dev, optional } = lock.packages[key]
      const scope = prefix ? 'runner' : dev ? 'development' : 'production'
      const direct = key === 'node_modules/' + name && name in { ...dependencies, ...devDependencies }
      paths.set(prefix + key, { path: prefix + key, scope, name, version, license, resolved, integrity,
        direct, optional: optional === true })
      counts[scope]++
      counts.total++
    }
    lock.packages = Object.fromEntries(Object.entries(lock.packages).reverse())
    await write(file, lock)
  }
  assert.deepEqual(header.summary, counts)
  assert.equal(packages.length, paths.size)
  for (const entry of packages) {
    const expected = paths.get(entry.path)
    paths.delete(entry.path)
    assert.deepEqual(entry, expected)
  }
  assert.equal(run().stdout, result.stdout)
  assert.deepEqual(JSON.parse(run('--summary').stdout), header)
})

test('拒绝清单漂移、同步篡改的直接来源、未知引擎及覆盖 npm 锁的文件', async t => {
  const { read, write, reject } = await checkout(t)
  const [manifest, lock] = await Promise.all([read('package.json'), read('package-lock.json')])
  await write('package.json', { ...manifest, overrides: { pg: 'file:../pg' } })
  reject(/未审字段/)
  await write('package.json', { ...manifest, dependencies: {} })
  reject(/清单与锁/)
  for (const version of ['file:../pg', 'npm:fork@1.0.0', '^8.0.0', 'latest']) {
    const dependencies = { ...manifest.dependencies, pg: version }
    lock.packages[''].dependencies = dependencies
    await Promise.all([write('package.json', { ...manifest, dependencies }), write('package-lock.json', lock)])
    reject(/精确版本/)
  }
  manifest.dependencies['legacy-engine'] = '1.0.0'
  lock.packages[''].dependencies = manifest.dependencies
  lock.packages['node_modules/legacy-engine'] = {
    ...lock.packages['node_modules/react'], version: '1.0.0',
    resolved: 'https://registry.npmjs.org/legacy-engine/-/legacy-engine-1.0.0.tgz',
  }
  await Promise.all([write('package.json', manifest), write('package-lock.json', lock)])
  reject(/复核锁文件/)
  await write('npm-shrinkwrap.json', lock)
  reject(/shrinkwrap/)
})

test('阻止两锁中的来源替换、冒名、未审许可、伪造摘要及缺失条目', async t => {
  const { read, write, reject } = await checkout(t)
  for (const [prefix, name] of [['', 'pg'], [official, sdk]]) {
    const file = prefix + 'package-lock.json'
    const lock = await read(file)
    const path = 'node_modules/' + name
    const original = lock.packages[path]
    const changes: [object, RegExp][] = [
      [{ resolved: 'file:../tarball.tgz' }, /npm 官方/],
      [{ resolved: original.resolved.replace('npmjs.org', 'npmjs.org.invalid') }, /npm 官方/],
      [{ resolved: original.resolved.replace('/-/', '/fork/-/') }, /npm 官方/],
      [{ name: 'fork' }, /npm 官方/],
      [{ link: true }, /npm 官方/],
      [{ license: undefined }, /未审核许可/],
      [{ license: 'AGPL-3.0-only' }, /未审核许可/],
      [{ license: 'MPL-2.0' }, /未审核许可/],
      [{ dev: true }, /依赖范围/],
      [{ integrity: undefined }, /SHA-512/],
      [{ integrity: 'sha512-' + 'A'.repeat(86) + '==' }, /复核锁文件/],
      [{ dependencies: { ...original.dependencies, injected: 'git+https://example.invalid/repo' } }, /依赖来源/],
    ]
    for (const [patch, reason] of changes) {
      lock.packages[path] = { ...original, ...patch }
      await write(file, lock)
      reject(reason)
    }
    lock.packages[path] = original
    await write(file, lock)
  }
  const lock = await read('package-lock.json')
  delete lock.packages['node_modules/pg-pool']
  await write('package-lock.json', lock)
  reject(/缺少锁定条目/)
})
