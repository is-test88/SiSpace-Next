import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { destination } from '../deployment/prepare.ts'
import { activate, digest } from '../deployment/release.ts'
import { preflight } from '../deployment/enterprise.ts'

function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'deployment-'))
  t.after(() => rmSync(base, {recursive:true,force:true}))
  return base
}

test('发布与回退使用指定摘要，拒绝篡改、外部路径、未受管链接和覆盖普通文件', t => {
  const base = fixture(t)
  const current = join(base,'current')
  function prepare(label: string) {
    const folder = join(base, label)
    mkdirSync(join(folder, 'deployment'), {recursive:true})
    writeFileSync(join(folder, 'deployment/enterprise.ts'), label)
    chmodSync(folder,0o755)
    chmodSync(join(folder,'deployment'),0o755)
    chmodSync(join(folder,'deployment/enterprise.ts'),0o644)
    return digest(folder)
  }
  const first = prepare('one')
  const second = prepare('two')
  activate(base, 'one', first)
  assert.equal(activate(base, 'two', second).previous, 'one')
  assert.throws(() => activate(base, 'one', second))
  assert.equal(readlinkSync(current), 'two')
  chmodSync(join(base, 'one/deployment/enterprise.ts'),0o600)
  assert.throws(() => activate(base, 'one', first))
  chmodSync(join(base, 'one/deployment/enterprise.ts'),0o644)
  assert.equal(readlinkSync(current), 'two')
  assert.equal(activate(base, 'one', first).previous, 'two')
  writeFileSync(join(base, 'two/deployment/enterprise.ts'), 'altered')
  assert.throws(() => activate(base, 'two', second))
  assert.throws(() => activate(base, '../one', first))
  assert.equal(readlinkSync(current), 'one')
  rmSync(current)
  symlinkSync('/other', current)
  assert.throws(() => activate(base, 'one', first))
  rmSync(current)
  writeFileSync(current, 'keep')
  assert.throws(() => activate(base, 'one', first))
  assert.equal(readFileSync(current,'utf8'), 'keep')
})

test('企业配置仅做离线校验，拒绝越权字段、弱权限凭据、明文远端数据库和错误端口', {
  skip: process.platform !== 'linux' || process.arch !== 'x64' || process.getuid?.() === 0,
}, t => {
  const root = fixture(t)
  const file = join(root,'enterprise.json')
  const catalog = join(root,'models.json')
  const keyFile = join(root,'model.key')
  writeFileSync(keyFile,'dummy',{mode:0o600})
  writeFileSync(catalog,JSON.stringify({models:[{ id:'primary', model:'model', name:'合成模型', keyFile,
    organizations:['north'], protocol:'messages', endpoint:'https://model.example.org/v1/messages' }]}),{mode:0o600})
  function check(changes = {}) {
    writeFileSync(file,JSON.stringify({ SISPACE_PUBLIC_ORIGIN:'https://portal.example.org',
      SISPACE_OIDC_ISSUER:'https://issuer.example.org', SISPACE_OIDC_CLIENT_ID:'client',
      SISPACE_OIDC_CLIENT_SECRET:'test', SISPACE_DATABASE_URL:'postgres://role:test@db.example.org/app?sslmode=verify-full',
      SISPACE_MODEL_CATALOG_FILE:catalog, ...changes }),{mode:0o600})
    return preflight(file)
  }
  assert.equal(check().SISPACE_PORT,'4317')
  const unix = 'postgresql://sispace_app:' + 'a'.repeat(64) + '@localhost/sispace?host=%2Fvar%2Frun%2Fpostgresql'
  assert.equal(check({SISPACE_DATABASE_URL:unix}).SISPACE_PORT,'4317')
  for (const url of [unix + '&user=postgres',unix.replace('localhost','db'), unix.replace('var','tmp')])
    assert.throws(() => check({SISPACE_DATABASE_URL:url}))
  for (const changes of [
    {SISPACE_MIGRATION_URL:'private'}, {SISPACE_PORT:'80'}, {SISPACE_OIDC_ISSUER:'http://bad.example.org'},
    {SISPACE_DATABASE_URL:'postgres://role:test@db.example.org/app'},
    {SISPACE_PUBLIC_ORIGIN:'https://portal.example.org/callback'}, {SISPACE_INTEGRATIONS_PORT:'4317'},
  ]) assert.throws(() => check(changes))
  chmodSync(keyFile,0o644)
  assert.throws(() => check())
})

test('同机入口固定端口，不缓存或重放请求，不开启查询串访问日志', () => {
  const conf = readFileSync('deployment/nginx.conf','utf8')
  for (const option of ['proxy_set_header Host $host;', 'proxy_buffering off;', 'proxy_cache off;',
    'access_log off;', 'proxy_next_upstream off;', '127.0.0.1:4317', 'healthz|readyz']) assert.ok(conf.includes(option))
  const service = readFileSync('deployment/sispace-next.service','utf8')
  for (const option of ['User=sispace','ProtectSystem=strict','LoadCredential=','NoNewPrivileges=yes'])
    assert.ok(service.includes(option))
})

test('隔离构建只接受已有受信目录和全新标签', t => {
  const base = fixture(t)
  assert.equal(destination(base, 'build-12_01'), base)
  for (const label of ['current', '../bad', 'release.0', '', 'a'.repeat(65)])
    assert.throws(() => destination(base,label))
  symlinkSync('missing',join(base,'occupied'))
  assert.throws(() => destination(base,'occupied'))
  assert.throws(() => destination('.', 'release'))
  assert.throws(() => destination(process.cwd(), 'release'))
  chmodSync(base,0o777)
  assert.throws(() => destination(base, 'release'))
})
