import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { ChildProcess, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'

const limit = 30_000

async function supervise(child: ChildProcess, name: string,
  run: (signal: AbortSignal, stage: (value: string) => void) => Promise<void>,
  now = () => performance.now()) {
  const started = now()
  const elapsed = () => Math.floor(now() - started)
  const controller = new AbortController()
  const closed = Promise.withResolvers<void>()
  let phase = '启动'
  let first = 'none'
  let timeout = 'none'
  let forced = false
  let exit: [number | null, NodeJS.Signals | null] | undefined
  let failure: unknown
  let escalation: NodeJS.Timeout | undefined
  let fallback: NodeJS.Timeout | undefined

  function terminate(reason: string) {
    if (first !== 'none' || exit || child.exitCode !== null || child.signalCode !== null) return
    first = `SIGTERM(${reason})@${elapsed()}ms`
    if (!child.kill('SIGTERM')) failure ??= new Error('SIGTERM 未送达')
  }
  function expire() {
    if (timeout !== 'none') return
    timeout = `${phase}@${elapsed()}ms`
    controller.abort()
    terminate('超时')
    // 额外时间只用于回收已失败的实例，不延长通过期限。
    escalation = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) forced = child.kill('SIGKILL')
      fallback = setTimeout(() => {
        child.stdout?.destroy()
        child.unref()
        closed.resolve()
      }, 2_000)
    }, 5_000)
  }
  const watchdog = setTimeout(expire, limit)
  child.on('error', error => { failure ??= error; controller.abort() })
  child.once('close', (code, signal) => {
    exit = [code, signal]
    controller.abort()
    closed.resolve()
  })
  try {
    await Promise.race([
      run(controller.signal, value => { phase = value }),
      closed.promise.then(() => { throw new Error('检查完成前进程已结束或回收超时') }),
    ])
  } catch (error) {
    failure ??= error
  }
  if (elapsed() >= limit) expire()
  if (timeout === 'none' && !exit) {
    terminate(failure ? '异常清理' : '正常停服')
    if (!failure && first !== 'none') phase = '停服'
  }
  await closed.promise
  clearTimeout(watchdog)
  clearTimeout(escalation)
  clearTimeout(fallback)
  const duration = elapsed()
  if (duration >= limit && timeout === 'none') timeout = `${phase}@${duration}ms`
  const [code, signal] = exit ?? [child.exitCode, child.signalCode]
  const detail = `${name} phase=${phase} elapsed=${duration}ms first=${first} timeout=${timeout}` +
    ` SIGKILL=${forced} close=${!!exit} code=${code} signal=${signal}`
  if (failure !== undefined || timeout !== 'none' || !exit || first === 'none') {
    throw new Error(detail, { cause: failure })
  }
  assert.equal(code, 0, detail)
  assert.equal(signal, null, detail)
}

test('停服先发 TERM，跨过 30 秒后即使正常退出也失败', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const child = new ChildProcess()
  const sent = Promise.withResolvers<void>()
  const kill = t.mock.method(child, 'kill', () => { sent.resolve(); return true })
  const result = supervise(child, '重启体验', async () => t.mock.timers.tick(29_999), Date.now)
  await Promise.race([sent.promise, result])
  t.mock.timers.tick(1)
  child.emit('close', 0, null)
  await assert.rejects(result, /重启体验 phase=停服 elapsed=30000ms first=SIGTERM\(正常停服\)@29999ms timeout=停服@30000ms .*code=0 signal=null/)
  assert.deepEqual(kill.mock.calls.map(call => call.arguments), [['SIGTERM']])
})

test('看门狗先发 TERM，中断启动后保留退出信号且不重复停服', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const child = new ChildProcess()
  const kill = t.mock.method(child, 'kill', () => true)
  const result = supervise(child, '首次体验', async signal => {
    await once(signal, 'abort')
    signal.throwIfAborted()
  }, Date.now)
  t.mock.timers.tick(30_000)
  await new Promise(resolve => setImmediate(resolve))
  child.emit('close', null, 'SIGTERM')
  await assert.rejects(result, /first=SIGTERM\(超时\)@30000ms timeout=启动@30000ms .*code=null signal=SIGTERM/)
  assert.deepEqual(kill.mock.calls.map(call => call.arguments), [['SIGTERM']])
})

test('体验请求和进程均不响应时有界强制回收并失败', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const child = new ChildProcess()
  const kill = t.mock.method(child, 'kill', () => true)
  const result = supervise(child, '团队演示', (_, stage) => {
    stage('turns')
    return new Promise<void>(() => {})
  }, Date.now)
  t.mock.timers.tick(30_000)
  t.mock.timers.tick(5_000)
  t.mock.timers.tick(2_000)
  await assert.rejects(result, /elapsed=37000ms .*timeout=turns@30000ms SIGKILL=true close=false/)
  assert.deepEqual(kill.mock.calls.map(call => call.arguments), [['SIGTERM'], ['SIGKILL']])
})

test('未超时的异常退出保留信号，不能当作正常停服', async t => {
  const child = new ChildProcess()
  t.mock.method(child, 'kill', () => {
    queueMicrotask(() => child.emit('close', null, 'SIGTERM'))
    return true
  })
  await assert.rejects(supervise(child, '重启体验', async () => {}),
    /first=SIGTERM\(正常停服\).*timeout=none .*code=null signal=SIGTERM/)
})

type App = { send(path: string, data?: object): Promise<any>, base: string, signal: AbortSignal }

async function withApp(name: string, cwd: string | undefined, check: (app: App) => Promise<void>) {
  const demo = cwd === undefined
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const address = probe.address()
  assert.ok(address && typeof address === 'object')
  const { port } = address
  await new Promise<void>(resolve => probe.close(() => resolve()))
  const base = 'http://127.0.0.1:' + port
  const child = spawn(process.execPath, ['server.ts', ...(demo ? ['--demo'] : [])], {
    env: {
      SISPACE_PORT: String(port), PATH: process.env.PATH, SISPACE_PG_BIN: process.env.SISPACE_PG_BIN,
      TMPDIR: cwd,
      ...(demo ? { SISPACE_MODEL_CATALOG_FILE: 'must-not-load', SISPACE_DATABASE_URL: 'must-not-connect' } : {}),
    }, stdio: ['ignore', 'pipe', 'inherit'],
  })
  await supervise(child, name, async (signal, stage) => {
    const lines = createInterface({ input: child.stdout, signal })
    const stream = lines[Symbol.asyncIterator]()
    const first = await stream.next()
    assert.ok(first.value?.includes(base))
    stage('会话')
    let response = await fetch(base + '/api/session', { signal })
    let cookie: string
    if (demo) {
      assert.equal(response.status, 401)
      let password: string | undefined
      for (let n = 0; n < 6; n++) {
        const line = (await stream.next()).value
        if (line?.startsWith('north  lin  ')) password = line.split('  ').at(-1)
      }
      assert.ok(password)
      const login = await fetch(base + '/api/login', {
        signal, method: 'POST', headers: { origin: base, 'content-type': 'application/json' },
        body: JSON.stringify({ organization: 'north', username: 'lin', password }),
      })
      assert.equal(login.status, 200)
      cookie = login.headers.get('set-cookie')!.split(';')[0]
      response = await fetch(base + '/api/session', { signal, headers: { cookie } })
    } else cookie = response.headers.get('set-cookie')!.split(';')[0]
    const { mode, csrf } = await response.json()
    assert.equal(mode, 'offline')
    const send = async (path: string, data?: object) => {
      stage(path)
      const result = await fetch(base + '/api/' + path, {
        signal, method: data ? 'POST' : 'GET', body: JSON.stringify(data),
        headers: { cookie, origin: base, 'x-csrf-token': csrf, 'content-type': 'application/json' },
      })
      assert.equal(result.status, 200)
      return result.json()
    }
    await check({ send, base, signal })
  })
}

test('本机体验与重启使用两个全新 PostgreSQL，关停清理临时目录', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'sispace-standalone-'))
  t.after(() => rmdir(cwd))
  await withApp('首次体验', cwd, async first => {
    const [employee] = await first.send('employees')
    const conversation = await first.send('turns', { requestId: 'sample', employeeId: employee.id, text: '如何记录沟通过程' })
    assert.match(conversation.messages[1].text, /未调用模型/)
    assert.ok(conversation.messages[1].sources.length)
  })
  assert.deepEqual(await readdir(cwd), [])
  await withApp('重启体验', cwd, async second => {
    assert.equal((await second.send('employees')).length, 2)
    assert.deepEqual(await second.send('conversations'), [])
  })
  assert.deepEqual(await readdir(cwd), [])
})

test('临时团队演示忽略持久库和运行器配置，只给成员分配 ER 顾问', async () => {
  await withApp('团队演示', undefined, async app => {
    const employees = await app.send('employees')
    assert.equal(employees.length, 1)
    assert.equal(employees[0].name, 'ER 顾问')
    assert.equal(employees[0].access, 'member')
    assert.equal(employees[0].instructions, '')
    assert.equal((await fetch(app.base + '/brand.svg', { signal: app.signal })).status, 200)
    const result = await app.send('turns', {
      employeeId: employees[0].id, text: '不认可绩效目标怎么沟通？', requestId: 'demo',
    })
    assert.ok(result.messages[1].sources.length > 0)
    assert.match(result.messages[1].text, /未调用模型/)
  })
})

test('企业入口缺少远程模型 API 时停止启动，禁止退回资料摘录', async t => {
  const data = await mkdtemp(join(tmpdir(), 'sispace-no-api-'))
  t.after(() => rm(data, { recursive: true, force: true }))
  const result = spawnSync(process.execPath, ['server.ts', '--enterprise'], {
    timeout: 5000, encoding: 'utf8',
    env: {
      SISPACE_DATA_DIR: data, SISPACE_PUBLIC_ORIGIN: 'https://portal.example.test',
      SISPACE_OIDC_ISSUER: 'https://identity.example.test', SISPACE_OIDC_CLIENT_ID: 'test',
      SISPACE_OIDC_CLIENT_SECRET: 'synthetic', SISPACE_DATABASE_URL: 'must-not-connect',
    },
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /企业模式需要配置远程模型 API/)
  assert.doesNotMatch(result.stderr, /synthetic|must-not-connect/)
  assert.equal(result.stdout, '')
})

test('显式指定企业网关时不能以本机或演示模式启动', () => {
  for (const name of ['SISPACE_RELAY_FILE','SISPACE_INTEGRATIONS_FILE','SISPACE_INTEGRATIONS_PORT']) {
    const result = spawnSync(process.execPath,['server.ts','--demo'],{timeout:5000,encoding:'utf8',env:{[name]:'synthetic-private'}})
    assert.equal(result.status,1)
    assert.match(result.stderr,/只能在企业模式启用/)
    assert.doesNotMatch(result.stderr,/synthetic-private/)
    assert.equal(result.stdout,'')
  }
})

test('体验入口缺少数据库工具时明确失败，禁止转用其他存储', () => {
  const out = spawnSync(process.execPath,['server.ts','--demo'],{encoding:'utf8',timeout:5000,
    env:{SISPACE_PG_BIN:'/nonexistent/pg-tools', SISPACE_DATABASE_URL:'do-not-print'}})
  assert.equal(out.status,1)
  assert.match(out.stderr,/无法创建临时 PostgreSQL/)
  assert.doesNotMatch(out.stderr,/do-not-print/)
  assert.equal(out.stdout,'')
})
