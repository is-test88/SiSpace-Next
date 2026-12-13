// Synthetic wire peer only. Installed under a temporary launcher name by runtime.test.ts.
import { createInterface } from 'node:readline'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

const fixtureDir = dirname(process.argv[1])
const observed = fixtureDir.endsWith('/cleanup-healthy')
function stage(name) {
  if (observed) writeFileSync(join(fixtureDir, 'stages'),
    `${process.pid} ${name} ${performance.now().toFixed(1)}ms\n`, { flag: 'a' })
}
stage('入口')

function isolatedEnvironment() {
  const allowed = ['DSH_HOME','HOME','LANG','PATH','TMPDIR']
  if (observed) {
    // 只在本轮私有工作目录留下派生键摘要。父进程独立探测，核对后才发送问题。
    const derived = Object.entries(process.env).filter(([key]) => !allowed.includes(key))
    if (!allowed.every(key => Object.hasOwn(process.env, key)) || derived.length > 1) return false
    if (derived.length) {
      const [[key, value]] = derived
      if (process.platform === 'linux') {
        if (key !== 'UV_USE_IO_URING' || value !== '0') return false
      } else if (process.platform === 'darwin') {
        if (key !== '__CF_USER_TEXT_ENCODING' || !/^0x[0-9a-f]+:0x[0-9a-f]+:0x[0-9a-f]+$/i.test(value) ||
            Number(value.split(':')[0]) !== process.getuid()) return false
      } else return false
    }
    const { hash } = process.getBuiltinModule('crypto')
    writeFileSync('derived.sha256', hash('sha256', JSON.stringify(derived)), { flag: 'wx', mode: 0o600 })
    return true
  }
  // 部分 Linux 环境的 Node 会自行补入此键。常规五键路径不额外启动进程。
  if (process.platform === 'linux' && Object.hasOwn(process.env, 'UV_USE_IO_URING')) {
    if (process.env.UV_USE_IO_URING !== '0') return false
    const probe = spawnSync(process.execPath, ['-e',
      'process.exitCode = Object.keys(process.env).length === 1 && process.env.UV_USE_IO_URING === "0" ? 0 : 1'],
      { env: {}, stdio: 'ignore', timeout: 1000 })
    if (probe.status !== 0) return false
    allowed.push('UV_USE_IO_URING')
  }
  if (process.platform === 'darwin') {
    // macOS 可在启动后补入编码。只与同一 Node 空环境启动的结果比对，禁止回显值。
    const key = '__CF_USER_TEXT_ENCODING'
    const probe = spawnSync(process.execPath, ['-e', 'process.stdout.write(process.env.__CF_USER_TEXT_ENCODING ?? "")'],
      { env: {}, encoding: 'utf8', stdio: ['ignore','pipe','ignore'], timeout: 1000 })
    if (probe.status !== 0) return false
    const clean = probe.stdout
    if (clean) {
      if (!/^0x[0-9a-f]+:0x[0-9a-f]+:0x[0-9a-f]+$/i.test(clean) ||
          Number(clean.split(':')[0]) !== process.getuid() || process.env[key] !== clean) return false
      allowed.push(key)
    }
  }
  const keys = Object.keys(process.env)
  return keys.length === allowed.length && keys.every(key => allowed.includes(key))
}

assert.ok(isolatedEnvironment(), 'Unexpected launcher environment')
stage('键值通过')

const send = frame => writeSync(1, JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
const reply = (id, result) => send({ id, result })
let sessionId, mode, context, prompt, route, isolation
let expected = 1
const notify = (method, values) => send({ method, params: { sessionId, ...values } })
const event = (type, data) => notify('session.event', { event: { type, data } })
const launches = join(fixtureDir, 'launches')
if (existsSync(launches)) {
  writeFileSync(launches, JSON.stringify({ pid: process.pid, root: dirname(process.cwd()) }) + '\n', { flag: 'a' })
}

function startDescendant(mode) {
  const worker = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
    stdio: ['ignore', mode === 'descendant-pipe' ? 'inherit' : 'ignore', 'ignore'],
  })
  assert.ok(worker.pid)
  writeFileSync(join(process.cwd(), 'synthetic'), mode)
  const trace = join(fixtureDir, mode)
  writeFileSync(trace + '.tmp', JSON.stringify({ pid: process.pid, child: worker.pid, root: dirname(process.cwd()) }))
  renameSync(trace + '.tmp', trace)
}

function exerciseWorkspace() {
  const dirs = [process.cwd(), process.env.HOME, process.env.DSH_HOME, process.env.TMPDIR]
  const start = dirs.map(dir => ({ entries: readdirSync(dir).length, mode: statSync(dir).mode & 0o777 }))
  for (const dir of dirs) writeFileSync(join(dir, 'sentinel'), mode, { mode: 0o600 })
  const outside = join(fixtureDir, 'outside-sentinel')
  symlinkSync(outside, join(process.env.HOME, 'outside-link'))
  process.stderr.write('SISPACE_R1_SYNTHETIC_LOG\n')
  return { start, outsideReadable: readFileSync(outside, 'utf8') === 'outside-fixture' }
}

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line)
  const { id, method, params } = request
  assert.equal(request.jsonrpc, '2.0')
  assert.equal(id, expected++)
  if (id === 1) {
    assert.equal(method, 'initialize')
    stage('已读初始化')
    assert.equal(params.cwd, process.cwd())
    assert.equal(params.approvalRequests, true)
    assert.equal(params.capabilities.userQuestions, true)
    assert.equal(params.maxTokens, 2048)
    assert.equal(process.argv.length, 2)
    route = [params.provider, params.model]
    const version = params.model === 'unsupported' ? '0.0.2' : '0.0.1'
    reply(id, { serverInfo: { name: 'deepseek-harness-sdk-runtime', version } })
    stage('初始化已回复')
  } else if (id === 2) {
    assert.equal(method, 'session/prompt')
    assert.equal(params.contentBlocks.length, 1)
    assert.equal(params.contentBlocks[0].type, 'text')
    sessionId = params.sessionId
    prompt = params.contentBlocks[0].text
    assert.ok(!prompt.startsWith('/'))
    context = JSON.parse(prompt.split('\n').at(-1))
    mode = context.question
    stage('收件')
    if (/^descendant-(normal|pipe|abort|timeout|crash|hold|eof)$/.test(mode)) {
      startDescendant(mode)
      if (mode === 'descendant-eof') {
        process.stdout.end()
        await wait(10_000)
        process.exit(13)
      }
      if (mode === 'descendant-crash') process.exit(13)
      if (mode === 'descendant-hold') {
        const deadline = performance.now() + 8000
        while (!existsSync(join(fixtureDir, 'resume-hold'))) {
          assert.ok(performance.now() < deadline)
          await wait(10)
        }
      }
      if (mode === 'descendant-timeout' || mode === 'descendant-abort') continue
    }
    if (mode === 'isolation-first' || mode === 'isolation-second') isolation = exerciseWorkspace()
    if (mode === 'eof-delayed-exit') {
      process.stdout.end()
      await wait(500)
      process.exit(13)
    }
    if (mode === 'timeout') {
      // 只有带启动记录的合成用例需要确认本进程已读到请求。
      if (existsSync(launches)) writeFileSync(join(fixtureDir, 'timeout-received'), String(process.pid), { flag: 'wx' })
      continue
    }
    if (mode === 'stderr') {
      process.stderr.write('SECRET')
      send({ id, error: { code: -32603, message: 'SECRET' } })
      continue
    }
    if (mode === 'malformed') { writeSync(1, 'SECRET\n'); continue }
    if (mode === 'overflow') { process.stdout.write('x'.repeat(2 * 1024 * 1024 + 1)); continue }
    if (mode === 'foreign') notify('session.status', { sessionId: 'other', status: 'running' })
    if (mode === 'invalid-utf8') { writeSync(1, Buffer.from([0xff, 0x0a])); continue }
    // The receipt often precedes the RPC result in this protocol.
    if (mode !== 'missing' && mode !== 'late') event('agent/inbox/spliced', { inserted: [{ id: 'queued' }] })
    notify('session.status', { status: 'running' })
    reply(mode === 'bad-id' ? 99 : id, { messageId: mode === 'wrong' || mode === 'delta-receipt' ? 'other' : 'queued' })
  } else if (id === 3) {
    assert.equal(method, 'session/wait')
    assert.equal(params.sessionId, sessionId)
    if (mode === 'late') event('agent/inbox/spliced', { inserted: [{ id: 'queued' }] })
    event('turn/start', { turn: 1 })
    event('agent/inbox/spliced', { inserted: [] })
    if (mode === 'approval' || mode === 'question') {
      send({ id: 99, method: mode === 'approval' ? 'approval/request' : 'user-question/ask', params: { sessionId } })
    }
    if (mode === 'tool') event('tool/call', { name: 'fake' })
    const report = JSON.stringify({
      pid: process.pid, cwd: process.cwd(), sessionId, home: process.env.HOME,
      dsh: process.env.DSH_HOME, tmp: process.env.TMPDIR, context, route,
      latest: prompt.includes('新事实优先'), isolation,
    })
    const content = [
      { type: 'reasoning', text: 'SECRET' },
      { type: 'text', text: mode === 'oversize' ? 'z'.repeat(12001) : '回答' },
      { type: 'text', text: report },
    ]
    const data = {
      turn: 1,
      message: { role: 'assistant', content: mode === 'empty' ? [] : content },
    }
    if (mode.startsWith('delta-')) {
      data.step = 1
      event('step/start', { turn: 1, step: 1 })
      const frame = {
        sessionId: mode === 'delta-foreign' ? 'foreign' : sessionId,
        type: mode === 'delta-hidden' ? 'reasoning-delta' : 'text-delta',
        index: mode === 'delta-gap' ? 1 : 0,
        turn: mode === 'delta-turn' ? 2 : 1,
        step: mode === 'delta-step' ? 2 : 1,
        text: mode === 'delta-mismatch' ? '临时正文' : 'SECRET',
      }
      notify('sispace.text', frame)
    }
    if (mode === 'tool-block') data.message.content.push({ type: 'tool-call', name: 'fake' })
    if (mode === 'interrupted') data.interrupted = true
    event('assistant/message', data)
    if (mode === 'twice') event('agent/inbox/spliced', { inserted: [{ id: 'second' }] })
    if (mode === 'crash') process.exit(13)
    if (mode !== 'no-end') {
      const kind = ['error','aborted','max-tokens'].includes(mode) ? mode : 'completed'
      event('turn/end', { turn: mode === 'other-turn' ? 2 : 1, reason: { kind } })
    }
    if (mode !== 'no-idle') notify('session.status', { status: 'idle' })
    reply(id, {})
  } else {
    assert.equal(method, 'shutdown')
    stage('关闭')
    assert.equal(params, undefined)
    if (mode === 'no-shutdown') process.exit(0)
    reply(id, {})
    if (mode === 'tail') writeSync(1, 'SECRET')
    process.exit(mode === 'bad-exit' ? 42 : 0)
  }
}
