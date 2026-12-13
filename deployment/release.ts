import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, constants, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
const valid = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
function directory(path: string) {
  const stat = lstatSync(path)
  assert.ok(stat.isDirectory() && !(stat.mode & 0o022))
  return realpathSync(path)
}

function walk(base: string, relative = '', skipModules = false): string[] {
  directory(join(base, relative))
  return readdirSync(join(base, relative), { withFileTypes: true }).flatMap(entry => {
    if (skipModules && entry.name === 'node_modules') return []
    const path = join(relative, entry.name)
    if (entry.isDirectory()) return walk(base, path, skipModules)
    assert.ok(entry.isFile() && !(lstatSync(join(base, path)).mode & 0o022))
    return [path]
  })
}

export function digest(dir: string) {
  const hash = createHash('sha256')
  for (const file of walk(dir).sort()) {
    const bytes = readFileSync(join(dir, file))
    hash.update(JSON.stringify([file, bytes.length])).update(bytes)
  }
  return hash.digest('hex')
}

function baseDir(base: string, label: string) {
  assert.match(label, valid)
  const path = directory(base)
  assert.ok(path !== root && !path.startsWith(root + sep))
  return path
}

// 从已安装并验证过的干净构建树复制明确批准的应用和运行依赖。排除本机配置、开发依赖和数据。
function stage(base: string, label: string) {
  const folder = join(baseDir(base, label), label)
  const exec = (...args: string[]) => execFileSync(process.execPath, args, {cwd: root, encoding: 'utf8', stdio: 'pipe'})
  exec('scripts/source-release.mjs')
  exec('runtime/official/pin.mjs', '--installed')
  const packages = JSON.parse(exec('scripts/dependency-audit.mjs')).packages as {
    path: string; scope: string; name: string; version: string; optional: boolean
  }[]
  const files = JSON.parse(readFileSync(join(root, 'scripts/source-files.json'), 'utf8')) as string[]
  const dist = walk(root, 'dist')
  assert.ok(dist.every(p => /^dist\/(index\.html|brand\.svg|THIRD-PARTY-NOTICES\.md|assets\/[a-zA-Z0-9_-]+\.(css|js))$/.test(p)))
  assert.ok(['dist/index.html','dist/brand.svg','dist/THIRD-PARTY-NOTICES.md'].every(p => dist.includes(p)))
  assert.ok(['.js','.css'].every(ext => dist.some(p => p.endsWith(ext))))
  files.push(...dist)
  for (const pkg of packages) {
    if (pkg.scope === 'development') continue
    const path = join(root, pkg.path)
    if (pkg.optional && !lstatSync(path, {throwIfNoEntry: false})) continue
    assert.equal(realpathSync(path), path)
    const meta = JSON.parse(readFileSync(join(path,'package.json'), 'utf8'))
    assert.equal(meta.name, pkg.name)
    assert.equal(meta.version, pkg.version)
    files.push(...walk(root, pkg.path, true))
  }
  mkdirSync(folder, {mode: 0o755})
  try {
    for (const file of files) {
      const source = join(root, file)
      assert.equal(realpathSync(source), source)
      const stat = lstatSync(source)
      assert.ok(stat.isFile() && !file.includes('..' + sep))
      const target = join(folder, file)
      mkdirSync(dirname(target), {recursive: true, mode: 0o755})
      copyFileSync(source, target, constants.COPYFILE_EXCL)
      // 构建方可使用私有 umask。制品仅含受审代码，独立运行账号必须能读取。
      chmodSync(target, stat.mode & 0o111 ? 0o755 : 0o644)
    }
    return {label, files: files.length, sha256: digest(folder)}
  } catch (error) {
    rmSync(folder, {recursive: true, force: true})
    throw error
  }
}

// 服务账号独立于发布账号。切换前检查所有子目录可遍历、普通文件可读。
function readable(path: string) {
  const stat = lstatSync(path)
  if (stat.isDirectory()) {
    assert.equal(stat.mode & 0o7777, 0o755)
    for (const name of readdirSync(path)) readable(join(path,name))
  } else {
    assert.ok(stat.isFile() && stat.nlink === 1 && [0o644,0o755].includes(stat.mode & 0o7777))
  }
}

// 恢复上一版也通过相同的摘要核对。只替换受管链接，不覆盖普通文件、目录或未识别链接。
export function activate(base: string, label: string, sha256: string) {
  const dir = baseDir(base, label)
  const target = directory(join(dir, label))
  const current = join(dir, 'current')
  assert.ok(label !== 'current' && lstatSync(join(target, 'deployment/enterprise.ts')).isFile())
  assert.match(sha256, /^[a-f0-9]{64}$/)
  readable(target)
  assert.equal(digest(target), sha256)
  const old = lstatSync(current, {throwIfNoEntry: false})
  let previous
  if (old) {
    assert.ok(old.isSymbolicLink())
    previous = readlinkSync(current)
    assert.match(previous, valid)
    directory(join(dir, previous))
  }
  const staged = join(dir, '.switch-' + randomUUID())
  symlinkSync(label, staged)
  try { renameSync(staged, current) }
  finally { rmSync(staged, {force: true}) }
  return { previous, current: label }
}

if (import.meta.main) {
  process.umask(0o022)
  const [action, base, label, sha256, stopped] = process.argv.slice(2)
  try {
    assert.notEqual(label, 'current')
    if (action === 'stage' && process.argv.length === 5) console.log(JSON.stringify(stage(base,label)))
    else if (action === 'activate' && process.argv.length === 7 && stopped === '--stopped')
      console.log(JSON.stringify(activate(base,label,sha256)))
    else throw new Error()
  } catch {
    console.error('部署操作未完成。请检查独立目录、停服参数、清单、构建、依赖、路径权限与版本摘要。')
    process.exitCode = 1
  }
}
