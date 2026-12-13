import {test} from 'node:test'
import assert from 'node:assert/strict'
import {chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer, request} from 'node:http'
import {once} from 'node:events'
import {initialize} from '../deployment/configure.ts'
import {ready} from '../deployment/health.ts'
import {spawn, spawnSync} from 'node:child_process'
import {lanOrigin} from '../identity/gateway.ts'
import {Directory} from '../identity/index.ts'
import {PostgresState} from '../postgres/state.ts'
import {testUrl} from './pg-env.ts'
import {randomBytes} from 'node:crypto'

test('容器初始化只写受保护的新模板，单独配置应用凭据，拒绝覆盖',t=>{
  const dir=mkdtempSync(join(tmpdir(),'container-config-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const url='postgresql://sispace_app:'+'a'.repeat(64)+'@localhost/sispace?host=%2Fvar%2Frun%2Fpostgresql'
  assert.throws(()=>initialize(dir,url+'&ssl=false'))
  assert.throws(()=>initialize(dir,url.replace('_app','_owner')))
  chmodSync(dir,0o755)
  assert.throws(()=>initialize(dir,url))
  chmodSync(dir,0o700)
  initialize(dir,url+'\n')
  const file=join(dir,'enterprise.json')
  assert.equal(lstatSync(file).mode&0o777,0o600)
  assert.equal(JSON.parse(readFileSync(file,'utf8')).SISPACE_DATABASE_URL,url)
  assert.equal(readFileSync(join(dir,'model.key'),'utf8'),'')
  assert.throws(()=>initialize(dir,''))
  assert.ok(!readFileSync(join(dir,'models.json'),'utf8').includes(url))
})

test('容器探针仅访问本机，校验 Host、响应状态与响应体', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'container-probe-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const file=join(dir,'enterprise.json')
  writeFileSync(file,JSON.stringify({SISPACE_PUBLIC_ORIGIN:'https://portal.example.org'}))
  let status=200, body='{"ok":true}'
  const server=createServer((req,res)=>{
    assert.equal(req.headers.host,'portal.example.org')
    assert.equal(req.url,'/readyz')
    res.writeHead(status)
    res.end(body)
  }).listen(0,'127.0.0.1')
  t.after(()=>{ server.close() })
  await once(server,'listening')
  const address=server.address()
  assert.ok(address && typeof address==='object')
  assert.equal(await ready(dir,address.port),true)
  status=503
  assert.equal(await ready(dir,address.port),false)
  status=200
  body='{"ok":false}'
  assert.equal(await ready(dir,address.port),false)
  writeFileSync(file,'{}')
  await assert.rejects(ready(dir,address.port))
})

test('本地口令和单用户入口拒绝容器端口开关',()=>{
  for(const flag of [[],['--team'],['--demo']]){
    const result=spawnSync(process.execPath,['server.ts',...flag],{encoding:'utf8',timeout:5000,env:{SISPACE_CONTAINER:'enterprise'}})
    assert.equal(result.status,1)
    assert.match(result.stderr,/容器入口与运行模式不匹配/)
  }
})

test('局域网入口仅接受私有 IPv4 来源，要求 PostgreSQL 凭据',()=>{
  for (const host of ['10.23.45.67','172.16.0.1','172.31.0.1','192.168.2.9'])
    assert.equal(lanOrigin(`http://${host}:58828`).host, host + ':58828')
  for (const value of [undefined,'http://127.0.0.1:58828','http://0.0.0.0:58828','http://8.8.8.8:58828',
    'http://172.32.0.1:58828','http://0x0a172d43:58828','http://10.23.45.67:80','http://10.23.45.67:58828/',
    'http://team.internal:58828','http://person@10.23.45.67:58828','https://10.23.45.67:58828'])
    assert.throws(()=>lanOrigin(value), /私有 IPv4/)
  const origin = 'http://10.23.45.67:58828'
  for (const [flag, env, message] of [
    ['--demo', {SISPACE_CONTAINER:'lan'}, /容器入口与运行模式不匹配/],
    ['--team', {SISPACE_LAN_ORIGIN:origin}, /仅用于局域网团队容器/],
    ['--team', {SISPACE_CONTAINER:'lan', SISPACE_LAN_ORIGIN:origin}, /需要 PostgreSQL 凭据文件/],
    ['--team', {SISPACE_CONTAINER:'lan', SISPACE_LAN_ORIGIN:origin, SISPACE_DATABASE_URL_FILE:'/unused', SISPACE_MESSAGES_URL:'https://example.invalid'}, /需要 PostgreSQL 凭据文件/],
  ] as const) {
    const result=spawnSync(process.execPath,['server.ts',flag],{encoding:'utf8',timeout:5000,env})
    assert.equal(result.status,1)
    assert.match(result.stderr,message)
  }
})

test('局域网团队通过指定来源登录，隔离组织并在重启后保留工作区', {timeout:30_000}, async t=>{
  const dir = mkdtempSync(join(tmpdir(),'sispace-lan-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const url = testUrl()
  const secret = join(dir,'database.url')
  writeFileSync(secret,url,{mode:0o600})
  const namespace = randomBytes(4).toString('hex')
  const northOrg = 'north-' + namespace
  const southOrg = 'south-' + namespace
  const actors = new Directory(new PostgresState(url))
  const north = await actors.provision({tenantId:northOrg,userId:'owner'},'北区维护人')
  const south = await actors.provision({tenantId:southOrg,userId:'owner'},'南区维护人')
  actors.close()
  const socket = createServer().listen(0,'127.0.0.1')
  await once(socket,'listening')
  const address = socket.address()
  assert.ok(address && typeof address !== 'string')
  const {port} = address
  await new Promise<void>(resolve=>socket.close(()=>resolve()))
  const host = '10.23.45.67:58828'
  const origin = 'http://' + host
  async function start(run: (context: Awaited<ReturnType<typeof login>>) => Promise<void>) {
    const server = spawn(process.execPath,['server.ts','--team'],{
      env:{SISPACE_CONTAINER:'lan', SISPACE_DATABASE_URL_FILE:secret, SISPACE_LAN_ORIGIN:origin, SISPACE_PORT:String(port)},
      stdio:['ignore','pipe','inherit'],
    })
    const stopped = once(server,'close')
    try {
      await Promise.race([once(server.stdout,'data'), stopped.then(()=>{throw Error('局域网团队启动失败')})])
      await run(await login(northOrg,north))
    } finally {
      server.kill('SIGTERM')
      assert.equal((await stopped)[0],0)
    }
  }
  async function call(path: string, headers: Record<string,string> = {}, payload?: object) {
    const req = request({hostname:'127.0.0.1', port, path, method:payload ? 'POST' : 'GET',
      headers:{host, ...(payload && {origin, 'content-type':'application/json'}), ...headers}})
    const response = once(req,'response')
    req.end(JSON.stringify(payload))
    const [res] = await response
    let body = ''
    for await (const chunk of res) body += chunk
    return {status:res.statusCode, headers:res.headers, data:JSON.parse(body)}
  }
  async function login(organization: string, password: string) {
    const session = await call('/api/login',{}, {organization,username:'owner',password})
    assert.equal(session.status,200)
    const value = session.headers['set-cookie'][0] as string
    assert.match(value,/^sispace_team_58828=.*; Path=\/api; HttpOnly; SameSite=Strict$/)
    const cookie = value.split(';')[0]
    const info = await call('/api/session',{cookie})
    assert.equal(info.data.organization,organization)
    assert.equal(info.data.mode,'offline')
    return {cookie,'x-csrf-token':String(info.data.csrf)}
  }
  await start(async owner=>{
    assert.equal((await call('/readyz')).status,200)
    assert.equal((await call('/readyz',{host:'wrong.invalid'})).status,403)
    assert.equal((await call('/api/session')).status,401)
    assert.equal((await call('/api/login',{origin:'http://other.invalid'},{organization:northOrg,username:'owner',password:north})).status,403)
    assert.equal((await call('/api/employees',owner,{name:'试用顾问',instructions:'使用合成资料'})).status,201)
    assert.deepEqual((await call('/api/employees',await login(southOrg,south))).data,[])
  })
  await start(async owner=>{
    const employees = await call('/api/employees',owner)
    assert.equal(employees.status,200)
    assert.deepEqual(employees.data.map((employee: { name: string })=>employee.name),['试用顾问'])
    const admin = new Directory(new PostgresState(url))
    try { admin.disable({tenantId:northOrg,userId:'owner'}) } finally { admin.close() }
    assert.equal((await call('/api/employees',owner)).status,401)
  })
})

test('构建上下文精确匹配允许清单，运行镜像不引入数据库工具和测试配置',()=>{
  const files:string[]=JSON.parse(readFileSync('scripts/source-files.json','utf8'))
  const ignore=readFileSync('.dockerignore','utf8')
  assert.equal(ignore,['**',...files.map(f=>'!'+f),''].join('\n'))
  const docker=readFileSync('Dockerfile','utf8')
  assert.ok(docker.includes('--network=none npm run check:integration'))
  const [runtime,demo]=docker.split(' AS runtime\n')[1].split('FROM runtime AS demo')
  assert.match(demo,/postgresql-17/)
  assert.match(demo,/FROM runtime AS production\s*$/)
  assert.ok(runtime.includes('USER 1000:1000'))
  assert.equal(runtime.match(/^COPY /gm)?.length,1)
  assert.ok(runtime.includes('--from=build --chown=0:0 /work/out/app/'))
  assert.doesNotMatch(runtime,/postgresql-17|npm ci|[.]env/)
  const compose=readFileSync('compose.yaml','utf8')
  assert.match(compose,/127\.0\.0\.1:\$\{SISPACE_PORT:-4317\}:4317/)
  assert.doesNotMatch(compose,/SISPACE_OIDC_CLIENT_SECRET|SISPACE_DATABASE_URL:/)
  assert.match(compose,/image: sispace-next-demo:/)
  assert.match(compose,/target: demo/)
  assert.equal(compose.match(/create_host_path: false/g)?.length,3)
  assert.match(compose,/deployment\/health\.ts/)
  assert.match(compose,/profiles: \["lan"\]/)
  assert.match(compose,/\$\{SISPACE_LAN_HOST:-127\.0\.0\.1\}:\$\{SISPACE_LAN_PORT:-58828\}:4317/)
})

test('服务端、演示与客户端均遵守单一存储及 PC 交付边界',()=>{
  const files:string[]=JSON.parse(readFileSync('scripts/source-files.json','utf8'))
  for(const path of files){
    if(path.startsWith('tests/')) continue
    if(/\.(?:ts|tsx|mjs)$/.test(path)||path.endsWith('package.json')){
      assert.doesNotMatch(readFileSync(path,'utf8'),/['"](?:node:sqlite|(?:better-)?sqlite3?|:memory:)['"]/i,path)
    }
    if(path.startsWith('web/') && path.endsWith('.css')){
      assert.doesNotMatch(readFileSync(path,'utf8'),/@media[^{]*(?:max-width|pointer:\s*coarse|hover:\s*none)/i,path)
    }
  }
})
