import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

function fixture(t: TestContext) {
  const tmp = mkdtempSync(join(tmpdir(), 'source-check-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const cwd = join(tmp, 'dev')
  const out = join(tmp, 'output')
  const refs = join(tmp, 'references')
  const script = 'scripts/source-release.mjs'
  const manifest = 'scripts/source-files.json'
  const names = ['LICENSE', 'AGENTS.md', 'README.md', 'docs/provenance.md', 'knowledge/THIRD-PARTY-NOTICES.md',
    'package-lock.json', 'runtime/official/package-lock.json', 'demo.ts', manifest, script, '.gitignore'].sort()
  function put(name: string, data: string | Buffer) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true })
    writeFileSync(join(cwd, name), data)
  }
  for (const p of names) put(p, 'sample ' + p)
  put('.gitignore', 'dist/\n.env\n')
  put('docs/lineage.md', 'private audit history')
  put(manifest, JSON.stringify(names))
  put(script, readFileSync(new URL('../scripts/source-release.mjs', import.meta.url)))
  const env = { PATH: process.env.PATH, HOME: tmp, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  const git = (...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd, env, encoding: 'utf8' })
  function commit() {
    git('add', '-A')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture')
  }
  git('init', '-q', '-b', 'main')
  commit()
  return { names, run, cwd, out, refs, git, commit, put, manifest }
}

test('只导出已提交清单，保留通知和来源，不带历史、数据与旧产物。快照本身可离线复核', t => {
  const { run, names, put, out, git } = fixture(t)
  put('.env', 'do not ship')
  put('dist/unused.js', 'stale file')
  const result = run('--export', out)
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.commit, git('rev-parse', 'HEAD'))
  assert.deepEqual(report.entries.map((x: { path: string }) => x.path), names)
  assert.deepEqual(readdirSync(out, { recursive: true, withFileTypes: true }).filter(e => e.isFile())
    .map(e => join(e.parentPath, e.name).slice(out.length + 1)).sort(), names)
  const digest = JSON.parse(execFileSync(process.execPath, ['scripts/source-release.mjs'], { cwd: out, encoding: 'utf8' })).digest
  assert.equal(digest, report.digest)
  assert.notEqual(run('--export', out).status, 0)
  put('demo.ts', 'modified')
  assert.match(run('--export', out + '-2').stderr, /干净/)
})

test('未批准文件、链接、二进制、外部指针和受版本控制的构建产物都不能混入源码', t => {
  const { run, put, cwd, names, manifest, commit, git, out } = fixture(t)
  put('unknown.ts', 'new file')
  assert.match(run().stderr, /清单不符/)
  rmSync(join(cwd, 'unknown.ts'))
  symlinkSync('demo.ts', join(cwd, 'link.ts'))
  assert.match(run().stderr, /禁止链接/)
  rmSync(join(cwd, 'link.ts'))
  for (const body of [Buffer.from([0xff]), 'version https://git-lfs.github.com/spec/v1']) {
    put('demo.ts', body)
    assert.match(run().stderr, /UTF-8/)
  }
  put('demo.ts', 'ok')
  put(manifest, JSON.stringify(names.filter(p => p !== 'LICENSE')))
  assert.match(run().stderr, /必需/)
  put(manifest, JSON.stringify(names))
  put('dist/extra.js', 'hidden')
  git('add', '-f', 'dist/extra.js')
  commit()
  assert.match(run('--export', out).stderr, /额外文件/)
})

test('外部对照只读取文件指纹，拦截改名后的同内容文件并拒绝不完整清单', t => {
  const { run, refs, git, out } = fixture(t)
  mkdirSync(refs)
  const compare = () => run('--against', refs, '--export', out)
  assert.match(compare().stderr, /没有可用/)
  const ref = { tree: git('rev-parse', 'HEAD^{tree}'), commit: git('rev-parse', 'HEAD'),
    files: [{ path: 'different-name.txt', size: 14, sha: git('rev-parse', 'HEAD:demo.ts') }] }
  const file = join(refs, 'test.json')
  writeFileSync(file, JSON.stringify({ ...ref, truncated: true }))
  assert.match(compare().stderr, /不完整/)
  writeFileSync(file, JSON.stringify(ref))
  assert.match(compare().stderr, /暂停导出并复核来源 demo.ts/)
  ref.files[0].sha = git('rev-parse', 'HEAD:docs/lineage.md')
  const good = JSON.stringify(ref)
  writeFileSync(file, good)
  const result = compare()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).comparison.distinctNonemptyBlobs, 1)
  assert.equal(readFileSync(file, 'utf8'), good)
})
