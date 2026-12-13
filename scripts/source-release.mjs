// 安装前即可运行。核验源文件，只有导出需要本地 Git，外部对照仅使用目录及对象摘要。
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isUtf8 } from 'node:buffer'

const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
const list = 'scripts/source-files.json'
const record = 'docs/lineage.md' // 仅在原开发仓库保存的对照记录。所有许可与来源声明都随源码交付。
const required = [list, 'LICENSE', 'AGENTS.md', 'README.md', 'docs/provenance.md',
  'knowledge/THIRD-PARTY-NOTICES.md', 'package-lock.json', 'runtime/official/package-lock.json']
const sha256 = b => createHash('sha256').update(b).digest('hex')
const oid = b => createHash('sha1').update('blob ' + b.length + '\0').update(b).digest('hex')
const fail = message => { throw new Error(message) }
const safe = p => ['.github/workflows/docker.yml', 'Dockerfile', '.dockerignore', 'compose.yaml', 'compose.postgres.yaml','deployment/docker-check.sh', 'deployment/compose-check.sh'].includes(p)
  || p === 'deployment/nginx.conf' || p === 'deployment/sispace-next.service' || p === '.gitignore' || p === '.node-version' || p === 'LICENSE'
  || /^(?:[a-z][a-z0-9-]*\/)*[a-zA-Z0-9][a-zA-Z0-9.-]*\.(?:ts|tsx|mjs|md|css|html|sql|svg)$/.test(p)
  || /^(?:(?:runtime\/official\/)?package(?:-lock)?|tsconfig|scripts\/source-files)\.json$/.test(p)

function files(dir = '') {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap(entry => {
    const p = dir + entry.name
    if (['.git', 'node_modules', 'runtime/official/node_modules', 'dist', '.data', 'coverage'].includes(p)) return []
    if (entry.isDirectory()) return files(p + '/')
    if (!entry.isFile()) fail('禁止链接或特殊文件 ' + p)
    if (entry.name === '.DS_Store' || /^\.env(?:\.|$)/.test(entry.name)) return []
    return p === record ? [] : [p]
  })
}
function snapshot() {
  const paths = files().sort()
  if (!paths.includes(list)) fail('缺少源码清单')
  const approved = JSON.parse(readFileSync(join(root, list), 'utf8'))
  if (!Array.isArray(approved) || !required.every(p => approved.includes(p))) fail('缺少必需的交付记录')
  const names = new Set()
  for (const p of approved) {
    if (typeof p !== 'string' || !safe(p) || names.has(p.toLowerCase())) fail('路径无效或重复 ' + p)
    names.add(p.toLowerCase())
  }
  if (JSON.stringify(paths) !== JSON.stringify(approved)) {
    const diff = [...paths.filter(p => !approved.includes(p)), ...approved.filter(p => !paths.includes(p))]
    fail('源码清单不符，请逐项复核新增、缺失文件及排序 ' + diff.join(', '))
  }
  return paths.map(path => {
    const data = readFileSync(join(root, path))
    if (!data.length || !isUtf8(data) || data.includes(0) || data.toString('utf8', 0, 128).startsWith('version https://git-lfs.github.com/spec/'))
      fail('源码必须是非空 UTF-8 文本，不能含二进制或外部文件指针 ' + path)
    return { path, size: data.length, sha: oid(data), sha256: sha256(data), data }
  })
}

function verifyGit(rows) {
  const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  })
  if (git('rev-parse', '--show-toplevel').trim() !== root || git('status', '--porcelain', '--untracked-files=all'))
    fail('只能在干净的项目根目录中导出已提交版本')
  const head = git('rev-parse', '--verify', 'HEAD^{commit}').trim()
  const byPath = new Map(rows.map(row => [row.path, row.sha]))
  for (const line of git('ls-tree', '-rz', head).split('\0').filter(Boolean)) {
    const match = /^100644 blob ([a-f0-9]{40})\t([^\t\n]+)$/.exec(line)
    if (!match) fail('不允许子模块、链接、可执行文件或非常规路径')
    const [, sha, path] = match
    if (path === record) continue
    if (byPath.get(path) !== sha) fail('提交中有额外文件或文件内容不一致 ' + path)
    byPath.delete(path)
  }
  if (byPath.size) fail('交付文件未完全纳入提交')
  return head
}

// 目录中每份 JSON 对应一棵已由审查人员验证完整的参考树。这里不读取外部程序源码。
function compare(rows, dir) {
  const refs = readdirSync(dir).filter(p => p.endsWith('.json')).sort()
  if (!refs.length) fail('没有可用的对照清单')
  const objects = new Set()
  const paths = new Set()
  const trees = new Set()
  const id = /^[a-f0-9]{40}$/
  for (const file of refs) {
    const path = join(dir, file)
    if (!lstatSync(path).isFile()) fail('对照清单必须是普通文件')
    const ref = JSON.parse(readFileSync(path, 'utf8'))
    if (!id.test(ref.tree) || !id.test(ref.commit) || ref.truncated || !Array.isArray(ref.files) || !ref.files.length)
      fail('对照树无效或不完整')
    trees.add(ref.tree)
    for (const f of ref.files) {
      if (!id.test(f.sha) || typeof f.path !== 'string' || !f.path || !Number.isSafeInteger(f.size) || f.size < 0) fail('对照文件记录无效')
      if (f.size) objects.add(f.sha)
      paths.add(f.path.toLowerCase())
    }
  }
  if (!objects.size) fail('缺少非空对照文件')
  const hits = rows.filter(f => objects.has(f.sha)).map(f => f.path)
  if (hits.length) fail('发现完全相同的非空文件，暂停导出并复核来源 ' + hits.join(', '))
  return { trees: [...trees].sort(), distinctNonemptyBlobs: objects.size, identicalFiles: hits,
    commonPaths: rows.filter(f => paths.has(f.path.toLowerCase())).map(f => f.path) }
}

function publish(rows, dir) {
  // 要求目标的父目录已存在且受操作者信任。禁止合并到已有目录。
  const out = join(realpathSync(dirname(resolve(dir))), basename(resolve(dir)))
  if (out.startsWith(root + sep) || out === root) fail('输出必须位于项目之外')
  mkdirSync(out, { mode: 0o700 })
  for (const { path, data } of rows) {
    const target = join(out, path)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    writeFileSync(target, data, { flag: 'wx', mode: 0o600 })
  }
}

const args = process.argv.slice(2)
const options = new Map()
while (args.length) {
  const flag = args.shift()
  const value = args.shift()
  if (!['--export', '--against'].includes(flag) || options.has(flag) || !value || value.startsWith('--'))
    fail('用法为 node scripts/source-release.mjs [--against 外部清单目录] [--export 新目录]')
  options.set(flag, value)
}
const rows = snapshot()
const fileset = rows.map(({ data, ...row }) => row)
const digest = sha256(JSON.stringify(fileset))
const comparison = options.has('--against') ? compare(rows, options.get('--against')) : null
const target = options.get('--export')
const commit = target ? verifyGit(rows) : undefined
if (target) publish(rows, target)
console.log(JSON.stringify({ schemaVersion: 1, files: rows.length, digest, comparison, commit,
  entries: target ? fileset : undefined }))
