// 仅核对 npm 声明。包体由干净安装核验，实际制品仍需单独清点、核对许可原文与通知。
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'

// 全部传递依赖均纳入基线。升级时先审核两版锁文件差异与来源记录，再更新对应指纹。
const reviewed = {
  '': 'd90eba9b0562438103158351c32904d3c9597fd10835ad4bbad669a428b28c51',
  'runtime/official/': '6178ef779bdea6408a857c8edf15c46f8f6c5398776030a398862f774d321596',
}
const licenses = {
  production: ['MIT', 'ISC'],
  development: ['MIT', 'ISC', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'BlueOak-1.0.0', 'MPL-2.0'],
  runner: ['MIT', 'ISC', 'Apache-2.0', 'BSD-3-Clause', '0BSD'],
}
const exact = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:alpha|beta|rc)\.(0|[1-9]\d*))?$/
const validName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const source = path => new URL('../' + path, import.meta.url)

async function read(path) {
  if (!(await lstat(source(path))).isFile()) throw Error('需要普通文件 ' + path)
  return JSON.parse(await readFile(source(path), 'utf8'))
}

function fingerprint(lock) {
  const json = JSON.stringify(lock, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)
  return createHash('sha256').update(json).digest('hex')
}

// 按 npm 的就近解析向上查找嵌套包。生产依赖先遍历，共享包不得由 dev 标记降级。
function scopes(packages, runner) {
  const found = new Map()
  function visit(parent, deps, scope, optionalPeers = {}) {
    for (const [name, spec] of Object.entries(deps ?? {})) {
      if (!validName.test(name) || typeof spec !== 'string' || !/^[\d.+~<>=^* |a-z-]+$/.test(spec))
        throw Error('不允许的依赖来源 ' + parent + ' ' + name)
      let dir = parent
      let path
      while (true) {
        path = (dir ? dir + '/' : '') + 'node_modules/' + name
        if (!dir || packages[path]) break
        dir = dir.slice(0, Math.max(0, dir.lastIndexOf('/node_modules/')))
      }
      const row = packages[path]
      if (!row && optionalPeers[name]?.optional === true) continue
      if (!row) throw Error('缺少锁定条目 ' + name)
      if (found.has(path)) continue
      found.set(path, scope)
      visit(path, row.dependencies, scope)
      visit(path, row.optionalDependencies, scope)
      visit(path, row.peerDependencies, scope, row.peerDependenciesMeta)
    }
  }
  visit('', packages[''].dependencies, runner ? 'runner' : 'production')
  visit('', packages[''].devDependencies, 'development')
  return found
}

async function audit([prefix, approved]) {
  const path = prefix + 'package-lock.json'
  const [manifest, lock, shrinkwrap] = await Promise.all([
    read(prefix + 'package.json'), read(path), lstat(source(prefix + 'npm-shrinkwrap.json')).catch(error => {
      if (error.code !== 'ENOENT') throw error
    }),
  ])
  if (shrinkwrap) throw Error('发现覆盖锁文件的 npm-shrinkwrap.json ' + prefix)
  const { scripts, type, private: internal, ...root } = manifest
  const fields = ['name', 'version', 'license', 'engines', 'dependencies', 'devDependencies']
  if (internal !== true || type !== 'module' || root.license !== 'MIT' || Object.keys(root).some(k => !fields.includes(k))
    || lock.lockfileVersion !== 3 || lock.name !== root.name || lock.version !== root.version
    || !isDeepStrictEqual(lock.packages?.[''], root)) throw Error('清单与锁不一致或含未审字段 ' + path)
  const runner = prefix !== ''
  const direct = { ...root.dependencies, ...root.devDependencies }
  for (const [name, version] of Object.entries(direct)) {
    if (typeof version !== 'string' || !exact.test(version) || lock.packages['node_modules/' + name]?.version !== version)
      throw Error('直接依赖需锁定精确版本 ' + name)
    if (runner !== (name === '@deepseek-ai/cordis' || name.startsWith('@deepseek-ai/dsh-')))
      throw Error('运行器直接依赖未隔离 ' + name)
  }
  const byPath = scopes(lock.packages, runner)
  const packages = Object.keys(lock.packages).filter(Boolean).sort().map(key => {
    const scope = byPath.get(key)
    const row = lock.packages[key]
    const name = key.split('node_modules/').at(-1)
    const { version, resolved, integrity, license } = row
    if (!scope || (row.dev ?? false) !== (scope === 'development')) throw Error('依赖范围异常 ' + key)
    if (!licenses[scope].includes(license)) throw Error('未审核许可 ' + key)
    const tarball = 'https://registry.npmjs.org/' + name + '/-/' + name.split('/').at(-1) + '-' + version + '.tgz'
    if (typeof version !== 'string' || !exact.test(version) || row.link || row.inBundle
      || (row.name ?? name) !== name || resolved !== tarball)
      throw Error('需来自 npm 官方的原名精确版本 ' + key)
    if (typeof integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/.test(integrity))
      throw Error('需要 SHA-512 完整性摘要 ' + key)
    return { scope, path: prefix + key, name, version, license, resolved, integrity,
      direct: key === 'node_modules/' + name && Object.hasOwn(direct, name), optional: row.optional === true }
  })
  const sha256 = fingerprint(lock)
  if (sha256 !== approved) throw Error('须复核锁文件差异及来源 ' + path + ' SHA-256 ' + sha256)
  return { lock: { path, sha256 }, packages }
}

try {
  const args = process.argv.slice(2)
  if (args.length && (args.length !== 1 || args[0] !== '--summary'))
    throw Error('用法 node scripts/dependency-audit.mjs [--summary]')
  const audits = await Promise.all(Object.entries(reviewed).map(audit))
  const packages = audits.flatMap(result => result.packages)
  const summary = { production: 0, development: 0, runner: 0, total: packages.length }
  for (const row of packages) summary[row.scope]++
  console.log(JSON.stringify({ schemaVersion: 1, summary, locks: audits.map(result => result.lock),
    packages: args.length ? undefined : packages }, null, 2))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
