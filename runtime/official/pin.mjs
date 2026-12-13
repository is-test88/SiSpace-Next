// Explicit, all-at-once version changes. Do not install code or run lifecycle scripts.
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const exact = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(alpha|beta|rc)\.(0|[1-9]\d*))?$/
const [manifest, lock] = await Promise.all(['package.json', 'package-lock.json'].map(
  async file => JSON.parse(await readFile(new URL(file, import.meta.url), 'utf8'))))
const versions = process.argv.slice(2)
const cordis = '@deepseek-ai/cordis'
const sdk = '@deepseek-ai/dsh-sdk-jsonrpc-server'
const reviewed = new Set(['MIT', 'ISC', 'BSD-3-Clause', '0BSD', 'Apache-2.0'])

/** @param { { packages: Record<string, { version: string, license: string, resolved: string, integrity: string, dependencies: Record<string, string> }> } } candidate */
function verify(candidate) {
  const deps = manifest.dependencies
  assert.match(deps[sdk], exact)
  assert.match(deps[cordis], exact)
  assert.deepEqual(candidate.packages[''].dependencies, deps)
  for (const name of Object.keys(deps)) {
    assert.ok(name === cordis || name.startsWith('@deepseek-ai/dsh-'), name)
    const row = candidate.packages['node_modules/' + name]
    assert.equal(row.version, deps[name], name)
    assert.equal(row.license, 'MIT', name)
  }
  for (const path of Object.keys(candidate.packages).filter(Boolean)) {
    const row = candidate.packages[path]
    assert.ok(row.resolved?.startsWith('https://registry.npmjs.org/'), path)
    assert.match(row.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/, path)
    assert.ok(reviewed.has(row.license), '需要审核新依赖许可 ' + path)
    if (path.includes('node_modules/@deepseek-ai/dsh-')) assert.equal(row.version, deps[sdk], path)
    if (path.endsWith('node_modules/' + cordis)) assert.equal(row.version, deps[cordis], path)
  }
}

if (versions.length === 0 || (versions.length === 1 && versions[0] === '--installed')) {
  verify(lock)
  if (versions.length) {
    // A refreshed lockfile alone does not update an already-installed runner.
    await Promise.all(Object.keys(lock.packages).filter(path =>
      /(?:^|\/)node_modules\/@deepseek-ai\/(?:dsh-[\w-]+|cordis)$/.test(path)
    ).map(async path => {
      assert.match(path, /^(?:node_modules\/(?:@[\w-]+\/)?[\w.-]+\/?)+$/)
      assert.ok(!path.includes('..'))
      const file = new URL(path + '/package.json', import.meta.url)
      const actual = JSON.parse(await readFile(file, 'utf8'))
      assert.equal(actual.name, path.split('node_modules/').at(-1), path)
      assert.equal(actual.version, lock.packages[path].version, '请在运行器目录重装依赖 ' + path)
    }))
  }
} else {
  assert.ok(versions.length === 2 && versions.every(v => exact.test(v)), '需要精确的 DSH 版本和 Cordis 版本')
  const same = versions[0] === manifest.dependencies[sdk] && versions[1] === manifest.dependencies[cordis]
  for (const name of Object.keys(manifest.dependencies)) {
    manifest.dependencies[name] = name === cordis ? versions[1] : versions[0]
  }
  const stage = await mkdtemp(join(tmpdir(), 'sispace-pin-'))
  try {
    const next = JSON.stringify(manifest, null, 2) + '\n'
    await writeFile(join(stage,'package.json'), next)
    // Avoid stale peer constraints masking missing or incompatible releases.
    if (same) await writeFile(join(stage,'package-lock.json'), JSON.stringify(lock))
    execFileSync('npm', ['install','--package-lock-only','--strict-peer-deps','--ignore-scripts',
      '--no-fund','--no-audit','--registry=https://registry.npmjs.org/'], { cwd: stage, stdio: 'inherit' })
    const resolved = await readFile(join(stage,'package-lock.json'),'utf8')
    verify(JSON.parse(resolved))
    await writeFile(new URL('package.json',import.meta.url),next)
    await writeFile(new URL('package-lock.json',import.meta.url),resolved)
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}
console.log('DSH', manifest.dependencies[sdk], 'Cordis', manifest.dependencies[cordis])
