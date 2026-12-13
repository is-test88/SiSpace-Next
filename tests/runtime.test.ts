import test, { after, before, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { type ChildProcess, execFile, spawnSync } from 'node:child_process'
import { tracingChannel } from 'node:diagnostics_channel'
import { access, copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createAnswer } from '../runtime/index.ts'
import { runIsolated, RunnerUnavailable } from '../runtime/process.ts'
import { exchange } from '../runtime/protocol.ts'
import type { AnswerInput } from '../contracts.ts'

const input: AnswerInput = {
  employee: { id: 'private-id', name: '假期助手', instructions: '依据资料回答' },
  sources: [{ id: 'internal-id', title: '新规', content: '年假通过平台申请。' }],
  history: [{ role: 'assistant', text: '曾使用纸质申请表。' }],
  text: '/permission test',
}
let dir: string
let executable: string

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fixture-'))
  executable = join(dir, 'managed launcher.mjs')
  const fixture = await readFile(new URL('./fixtures/dsh.mjs', import.meta.url), 'utf8')
  await writeFile(executable, '#!' + process.execPath + '\n' + fixture, { mode: 0o700 })
})
after(() => rm(dir, { recursive: true, force: true }))

test('离线模式仅展示命中资料，未命中时不使用旧回答', async () => {
  const offline = createAnswer()
  const { text } = await offline(input)
  assert.match(text, /未调用模型/)
  assert.ok(text.includes(input.sources[0].content))
  assert.doesNotMatch(text, /纸质|internal-id/)
  const empty = await offline({ ...input, sources: [] })
  assert.match(empty.text, /没有找到/)
  assert.doesNotMatch(empty.text, /纸质/)
  const long = { ...input.sources[0], content: '略'.repeat(9000) + '年假申请' }
  const result = await offline({ ...input, text: '年假', sources: [long] })
  assert.ok(result.text.length < 1000 && result.text.includes('年假申请'))
})

const launcherKeys = ['DSH_HOME', 'HOME', 'LANG', 'PATH', 'TMPDIR']
function onlyLauncherKeys(pairs: string[]) {
  const keys = pairs.map(pair => pair.split('=', 1)[0]).sort()
  return keys.length === launcherKeys.length && keys.every((key, i) => key === launcherKeys[i])
}

test('实际启动只传五个环境键，系统同值和污染值也不得透传', async () => {
  // 系统可能在启动时重写值，必须先观察 Node 交给系统的键。只保存判断结果。
  const key = '__CF_USER_TEXT_ENCODING'
  const previous = process.env[key]
  const previousUv = process.env.UV_USE_IO_URING
  const pairs = launcherKeys.map(name => name + '=fixture')
  for (const extra of [key + '=' + (previous ?? ''), key + '=synthetic', 'UV_USE_IO_URING=0', 'UV_USE_IO_URING=1', 'UNEXPECTED=fixture']) {
    assert.ok(!onlyLauncherKeys([...pairs, extra]))
  }
  const starts: boolean[] = []
  const channel = tracingChannel('child_process.spawn').start
  function inspect(event: unknown) {
    const { options } = event as { options: { file: string; envPairs: string[] } }
    if (options.file === executable) starts.push(onlyLauncherKeys(options.envPairs))
  }
  channel.subscribe(inspect)
  try {
    const answer = createAnswer({ executable })
    await answer(input)
    process.env.UV_USE_IO_URING = '0'
    await answer(input)
    process.env.UV_USE_IO_URING = '1'
    process.env[key] = 'synthetic'
    await answer(input)
    assert.deepEqual(starts, [true, true, true])
  } finally {
    channel.unsubscribe(inspect)
    if (previousUv === undefined) delete process.env.UV_USE_IO_URING
    else process.env.UV_USE_IO_URING = previousUv
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  }
})

test('合成启动器拒绝额外环境键、错误用户和污染编码，不在错误中输出环境值', () => {
  const env = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: dir, TMPDIR: dir, DSH_HOME: dir }
  const clean = spawnSync(process.execPath, ['-e',
    'process.stdout.write(process.env.UV_USE_IO_URING === "0" ? "zero" : "absent")'],
    { env: {}, encoding: 'utf8', timeout: 1000 })
  assert.equal(clean.status, 0)
  const automatic = process.platform === 'linux' && clean.stdout === 'zero'
  const valid = spawnSync(process.execPath, [executable], { env, encoding: 'utf8', timeout: 3000 })
  assert.equal(valid.status, 0)
  // 在 Node 启动后注入，避免平台先覆盖伪造值。
  const key = '__CF_USER_TEXT_ENCODING'
  for (const mutation of [
    ...automatic ? [] : ['process.env.UV_USE_IO_URING="0"'],
    'process.env.UV_USE_IO_URING="1"',
    'process.env.UV_USE_IO_URING=""',
    'process.env.UV_USE_IO_URING="00"',
    'process.env.UV_USE_IO_URING="0"; process.env.EXTRA="SYNTHETIC_VALUE"',
    'delete process.env.HOME',
    'process.env.EXTRA="SYNTHETIC_VALUE"',
    'process.env.' + key + '="SYNTHETIC_VALUE"',
    'process.env.' + key + '="0xFFFFFFFFF:0x0:0x0"',
    'process.env.' + key + '="0x"+process.getuid().toString(16)+":0xFFFFFFFFF:0xFFFFFFFFF"',
  ]) {
    const preload = 'data:text/javascript,' + encodeURIComponent(mutation)
    const result = spawnSync(process.execPath, ['--import', preload, executable],
      { env, encoding: 'utf8', timeout: 3000 })
    assert.equal(result.status, 1)
    assert.ok(result.stderr.includes('Unexpected launcher environment'))
    assert.ok(!result.stderr.includes('SYNTHETIC_VALUE') && !result.stderr.includes('0xFFFFFFFFF'))
    assert.ok(!result.stdout)
  }
})

test('只接受显式绝对路径，错误配置和启动失败不会降级为本地摘录', async () => {
  for (const executable of ['', 'dsh', './dsh']) {
    assert.throws(() => createAnswer({ executable }), /配置无效/)
  }
  assert.throws(() => createAnswer({ executable, timeoutMs: 75001 }), /配置无效/)
  await assert.rejects(createAnswer({ executable: join(dir, 'missing') })(input), /受管助手未能/)
  await assert.rejects(createAnswer({ executable, model: 'unsupported' })(input), /受管助手未能/)
})

test('正常交换仅返回已提交正文，隔离进程、目录和会话，限制上下文并优先本轮资料', async () => {
  const answer = createAnswer({ executable, provider: 'demo', model: 'fixture' })
  const history = Array.from({ length: 18 }, (_, i) => ({ role: 'user' as const, text: '消息' + i }))
  const replies = await Promise.all([answer(input), answer({ ...input, text: '并发', history })])
  const [a, b] = replies.map(({ text }) => {
    assert.match(text, /^回答/)
    assert.doesNotMatch(text, /private-id|internal-id|SECRET/)
    return JSON.parse(text.slice(2))
  })
  assert.deepEqual(a.route, ['demo', 'fixture'])
  assert.equal(a.context.question, input.text)
  assert.deepEqual(a.context.history, input.history)
  assert.deepEqual(a.context.sources, [{ title: '新规', content: '年假通过平台申请。' }])
  assert.ok(a.latest)
  assert.deepEqual(b.context.history, history.slice(-12))
  for (const key of ['pid', 'sessionId', 'cwd', 'home', 'dsh', 'tmp']) assert.notEqual(a[key], b[key])
  for (const report of [a, b]) {
    const root = dirname(report.cwd)
    assert.equal(new Set([report.cwd, report.home, report.dsh, report.tmp]).size, 4)
    for (const path of [report.home, report.dsh, report.tmp]) assert.equal(dirname(path), root)
    await assert.rejects(access(root), { code: 'ENOENT' })
  }
})

test('支持入队确认早于事件，默认使用 SDK 路由', async () => {
  const { text } = await createAnswer({ executable })({ ...input, text: 'late' })
  assert.deepEqual(JSON.parse(text.slice(2)).route, ['deepseek-official', 'deepseek-v4-flash'])
})

test('审批只回复拒绝，提问只回复取消，两个分支均终止会话', async () => {
  for (const method of ['approval/request', 'user-question/ask']) {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    let decision
    stdin.on('data', bytes => {
      const frame = JSON.parse(bytes.toString())
      if (frame.id === 88) {
        decision = frame.result
        return
      }
      const payload = frame.id === 1
        ? { id: 1, result: { serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' } } }
        : { method, id: 88, params: { sessionId: frame.params.sessionId } }
      stdout.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n')
    })
    await assert.rejects(exchange(stdin, stdout, '/', 'demo', 'demo', 'demo'), /refused/)
    assert.deepEqual(decision, method === 'approval/request' ? { outcome: 'rejected' } : { cancelled: true })
    stdin.destroy()
    stdout.destroy()
  }
})

test('超时主动终止挂起进程', { timeout: 5000 }, async () => {
  const answer = createAnswer({ executable, timeoutMs: 200 })
  await assert.rejects(answer({ ...input, text: 'timeout' }), /受管助手未能/)
})

type ChildTrace = { pid: number; child: number; root: string }

async function trace(mode: string): Promise<ChildTrace> {
  const deadline = performance.now() + 2500
  while (true) {
    try { return JSON.parse(await readFile(join(dir, mode), 'utf8')) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || performance.now() >= deadline) throw error
      await wait(10)
    }
  }
}

async function isLive(pid: number) {
  try {
    // An adopted orphan may remain a zombie until the test environment's init reaps it.
    if (process.platform === 'linux') {
      const status = await readFile(`/proc/${pid}/stat`, 'utf8')
      return status.slice(status.lastIndexOf(')') + 2, status.lastIndexOf(')') + 3) !== 'Z'
    }
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) return false
    throw error
  }
}

async function assertClean({ pid, child, root }: ChildTrace) {
  const deadline = performance.now() + 1000
  let live: boolean[]
  do {
    live = await Promise.all([pid, child].map(isLive))
    if (!live.some(Boolean)) break
    await wait(10)
  } while (performance.now() < deadline)
  assert.deepEqual(live, [false, false], '主进程与同组派生进程应停止')
  await assert.rejects(access(root), { code: 'ENOENT' })
  await assert.rejects(access(dirname(root)), { code: 'ENOENT' })
}

test('两轮使用空白的私有目录与不同会话，移除合成标记并保留目录外的文件', async () => {
  const sentinel = join(dir, 'outside-sentinel')
  await writeFile(sentinel, 'outside-fixture', { mode: 0o600 })
  const key = 'SISPACE_R1_SYNTHETIC_PARENT'
  const previous = process.env[key]
  process.env[key] = 'parent-fixture'
  const answer = createAnswer({ executable, model: 'fixture' })
  let firstSession: string | undefined
  let firstRoot: string | undefined
  try {
    for (const round of ['first', 'second']) {
      const question = 'isolation-' + round
      const { text } = await answer({ ...input, text: question, history: [], sources: [
        { id: 'synthetic', title: '本轮资料', content: 'original-' + round },
      ] })
      assert.doesNotMatch(text, /parent-fixture|SISPACE_R1_SYNTHETIC_LOG|SECRET/)
      const report = JSON.parse(text.slice(2))
      assert.deepEqual(report.isolation, {
        start: Array.from({ length: 4 }, () => ({ entries: 0, mode: 0o700 })), outsideReadable: true,
      })
      assert.deepEqual(report.context.sources, [{ title: '本轮资料', content: 'original-' + round }])
      const root = dirname(report.cwd)
      assert.notEqual(report.sessionId, firstSession)
      assert.notEqual(root, firstRoot)
      await assert.rejects(access(root), { code: 'ENOENT' })
      assert.equal(await readFile(sentinel, 'utf8'), 'outside-fixture')
      firstSession = report.sessionId
      firstRoot = root
    }
  } finally {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  }
})

for (const scenario of ['normal', 'pipe', 'crash', 'timeout'] as const) {
  test('主进程结束后回收同组派生进程和目录 / ' + scenario, { timeout: 7000 }, async () => {
    const mode = 'descendant-' + scenario
    const answer = createAnswer({ executable, timeoutMs: scenario === 'timeout' ? 1500 : 3500 })
    const result = answer({ ...input, text: mode })
    if (scenario === 'normal' || scenario === 'pipe') assert.match((await result).text, /^回答/)
    else await assert.rejects(result, { message: '受管助手未能完成本轮回答，请稍后重试' })
    await assertClean(await trace(mode))
  })
}

test('仅关闭输出仍存活的主进程和后代在请求超时前被回收', { timeout: 5000 }, async () => {
  const answer = createAnswer({ executable, timeoutMs: 6500 })
  const text = 'descendant-eof'
  await assert.rejects(answer({ ...input, text }), { message: '受管助手未能完成本轮回答，请稍后重试' })
  await assertClean(await trace(text))
})

test('取消与多次终止信号只回收本轮，并发轮保留到自己结束', { timeout: 10_000 }, async () => {
  const answer = createAnswer({ executable, timeoutMs: 6500 })
  const controller = new AbortController()
  const survivor = answer({ ...input, text: 'descendant-hold' })
  const current = answer({ ...input, text: 'descendant-abort' }, { signal: controller.signal })
  const cancelled = assert.rejects(current, { name: 'AbortError', message: '已取消回答' })
  const settled = Promise.allSettled([cancelled, survivor])
  try {
    const [other, aborted] = await Promise.all([trace('descendant-hold'), trace('descendant-abort')])
    assert.notEqual(other.root, aborted.root)
    controller.abort()
    controller.abort()
    await cancelled
    await assertClean(aborted)
    assert.ok(await isLive(other.pid) && await isLive(other.child))
    assert.equal(await readFile(join(other.root, 'work', 'synthetic'), 'utf8'), 'descendant-hold')
    await writeFile(join(dir, 'resume-hold'), '')
    assert.match((await survivor).text, /^回答/)
    await assertClean(other)
  } finally {
    controller.abort()
    await writeFile(join(dir, 'resume-hold'), '')
    await settled
  }
})

async function observedLauncher(name: string, parent = dir) {
  const folder = join(parent, name)
  await mkdir(folder)
  const path = join(folder, 'launcher.mjs')
  const log = join(folder, 'launches')
  await copyFile(executable, path)
  await writeFile(log, '')
  return {
    path, folder,
    async launches(): Promise<{ pid: number; root: string }[]> {
      const lines = (await readFile(log, 'utf8')).trim()
      return lines ? lines.split('\n').map(line => JSON.parse(line)) : []
    },
  }
}

const launchConfig = { provider: 'demo', model: 'fixture', timeoutMs: 4000 }
const fixturePrompt = (question: string) => JSON.stringify({ question })

for (const scenario of ['directory', 'missing', 'symlink', 'parent'] as const) {
  test('清理只接受创建时的目录和私有父目录 / ' + scenario, async t => {
    const fixture = await observedLauncher('workspace-' + scenario)
    const config = { ...launchConfig, executable: fixture.path }
    const answer = createAnswer(config)
    const foreign = join(fixture.folder, 'unrelated')
    await mkdir(foreign, { mode: 0o700 })
    await writeFile(join(foreign, 'marker'), 'other-run')
    let original: string | undefined
    let replacement: string | undefined
    await assert.rejects(answer({ ...input, text: 'swap' }, {
      signal: new AbortController().signal,
      beforeSend: async () => {
        const [{ root }] = await fixture.launches()
        const privateParent = dirname(root)
        t.after(() => rm(privateParent, { recursive: true, force: true }))
        const target = scenario === 'parent' ? dirname(root) : root
        original = join(fixture.folder, 'original')
        await writeFile(join(target, 'marker'), 'this-run')
        await rename(target, original)
        if (scenario === 'missing') return
        if (scenario === 'symlink') {
          await symlink(foreign, target)
        } else {
          await mkdir(target, { mode: 0o700 })
          await writeFile(join(target, 'marker'), 'replacement')
          if (scenario === 'parent') {
            await mkdir(join(target, basename(root)), { mode: 0o700 })
          }
        }
        replacement = target
      },
    }), { message: '受管助手已暂停，请联系管理员核对并恢复' })
    assert.ok(original)
    assert.equal(await readFile(join(original, 'marker'), 'utf8'), 'this-run')
    assert.equal(await readFile(join(foreign, 'marker'), 'utf8'), 'other-run')
    if (scenario === 'symlink') assert.ok((await lstat(replacement!)).isSymbolicLink())
    if (scenario === 'directory' || scenario === 'parent') {
      assert.equal(await readFile(join(replacement!, 'marker'), 'utf8'), 'replacement')
    }
    if (scenario === 'parent') assert.ok(await lstat(join(original, basename((await fixture.launches())[0].root))))
    await assert.rejects(runIsolated(config, fixturePrompt('held')), RunnerUnavailable)
    assert.equal((await fixture.launches()).length, 1)
  })
}

test('输出结束后清组被拒绝，即使主进程随后自行退出也暂停并保留工作区', async t => {
  const affected = await observedLauncher('eof-denied')
  const config = { ...launchConfig, executable: affected.path }
  const originalKill = process.kill
  let target: number | undefined
  let deniedWhileLive = 0
  t.mock.method(process, 'kill', (pid: number, signal: NodeJS.Signals | number) => {
    if (target !== undefined && pid === -target && signal === 'SIGKILL') {
      originalKill(target, 0)
      deniedWhileLive++
      throw Object.assign(new Error('synthetic denial'), { code: 'EPERM' })
    }
    return originalKill(pid, signal)
  })
  await assert.rejects(runIsolated(config, fixturePrompt('eof-delayed-exit'), {
    signal: new AbortController().signal,
    beforeSend: async () => {
      const [launch] = await affected.launches()
      target = launch.pid
      t.after(() => rm(dirname(launch.root), { recursive: true, force: true }))
    },
  }), RunnerUnavailable)
  const [{ pid, root }] = await affected.launches()
  assert.equal(deniedWhileLive, 1)
  assert.equal(await isLive(pid), false)
  assert.ok((await lstat(root)).isDirectory())
  await assert.rejects(runIsolated(config, fixturePrompt('retry')), RunnerUnavailable)
  assert.equal((await affected.launches()).length, 1)
})

const probeCode = "process.stdout.write(require('node:crypto').hash('sha256', JSON.stringify(Object.entries(process.env))))"

function matchesProbe(expected: string | undefined, actual: string, elapsed: number, limit: number) {
  return elapsed < limit && typeof expected === 'string' && /^[a-f0-9]{64}$/.test(expected) && expected === actual
}

async function recoveryQuestions(t: TestContext, healthy: Awaited<ReturnType<typeof observedLauncher>>, timeoutMs: number) {
  const other = createAnswer({ executable: healthy.path, timeoutMs })
  const stages = join(healthy.folder, 'stages')
  await writeFile(stages, '')
  // 两轮均从启动前计时。只有完成 initialize 才会进入 beforeSend。
  return async function ask(round: string, question: AnswerInput, program = probeCode) {
    const start = performance.now()
    const channel = tracingChannel('child_process.spawn').start
    const timeline: string[] = []
    const mark = (phase: string) => timeline.push(`${phase} ${(performance.now() - start).toFixed(1)}ms`)
    let pid: number | undefined
    let work: string | undefined
    let allowed = false
    function observe(event: unknown) {
      const { process: child, options } = event as {
        process: ChildProcess
        options: { file: string; cwd: string; envPairs: string[] }
      }
      if (options.file !== healthy.path) return
      if (onlyLauncherKeys(options.envPairs)) work = options.cwd
      mark('发起启动')
      child.once('spawn', () => {
        pid = child.pid
        mark('已启动 ' + pid)
      })
      child.once('exit', () => mark('退出'))
    }
    channel.subscribe(observe)
    let readyMs: number | undefined
    let probe: ChildProcess | undefined
    // other 同步进入运行器并设置截止时间。微任务与工作区准备并行，不预热、不复用。
    const baseline = Promise.resolve().then(async () => {
      const remaining = Math.floor(timeoutMs - (performance.now() - start))
      if (remaining <= 0) return
      const result = promisify(execFile)(process.execPath, ['-e', program], {
        env: {}, timeout: remaining, killSignal: 'SIGKILL', maxBuffer: 128,
      })
      probe = result.child
      mark('探测启动 ' + probe.pid)
      const { stdout } = await result
      mark('探测完成')
      return stdout
    }).catch(() => {
      mark('探测失败')
      return undefined
    })
    try {
      const answer = await other(question, {
        signal: new AbortController().signal,
        beforeSend: async () => {
          readyMs = performance.now() - start
          mark('收到初始化回执')
          if (!work || !pid) throw new Error('启动键异常')
          const [expected, actual] = await Promise.all([baseline, readFile(join(work, 'derived.sha256'), 'utf8')])
          if (!matchesProbe(expected, actual, performance.now() - start, timeoutMs)) throw new Error('探测未通过')
          allowed = true
          mark('核对通过')
        },
      })
      assert.ok(allowed, '回答前必须核对本轮探测')
      return answer
    } catch (cause) {
      const elapsed = performance.now() - start
      const phase = readyMs === undefined ? '初始化未完成' : `初始化耗时 ${readyMs.toFixed(1)} ms`
      t.diagnostic(`${round}：${phase}，含清理共 ${elapsed.toFixed(1)} ms，时限 ${timeoutMs} ms`)
      if (readyMs === undefined) throw new Error(round + '初始化未完成', { cause })
      if (!allowed) throw new Error(round + '环境核对未通过', { cause })
      throw cause
    } finally {
      channel.unsubscribe(observe)
      if (probe && probe.exitCode === null && probe.signalCode === null) probe.kill('SIGKILL')
      await baseline
      mark('含清理')
      // 取证读取不计入挂起轮的耗时下界。两个进程各自计时，只输出固定阶段。
      t.after(async () => {
        assert.ok(probe?.pid, '每轮必须独立启动空环境探测')
        assert.equal(await isLive(probe.pid), false, '探测进程未回收')
        const trace = (await readFile(stages, 'utf8')).split('\n')
          .filter(line => line.startsWith(pid + ' ') &&
            /^\d+ (入口|键值通过|已读初始化|初始化已回复|收件|关闭) \d+\.\dms$/.test(line))
        t.diagnostic(`${round} 父进程：${timeline.join('，')}。夹具进程内：${trace.join('，') || '无记录'}`)
      })
    }
  }
}

test('独立探测只在本轮时限内放行，拒绝、污染、挂起及迟到不复用上一轮结果', { timeout: 10_000 }, async t => {
  const digest = 'a'.repeat(64)
  assert.ok(matchesProbe(digest, digest, 799, 800))
  assert.ok(!matchesProbe(digest, digest, 800, 800))
  assert.ok(!matchesProbe(digest, digest, 801, 800))
  const healthy = await observedLauncher('cleanup-healthy', await mkdtemp(join(dir, 'negative-')))
  const ask = await recoveryQuestions(t, healthy, 800)
  assert.match((await ask('先前成功轮', input)).text, /^回答/)
  for (const [phase, program] of [
    ['拒绝', 'process.exit(9);'],
    ['污染', 'process.env.EXTRA="synthetic";' + probeCode],
    ['挂起', probeCode + ';setInterval(() => {}, 1000)'],
    ['迟到', `setTimeout(() => { ${probeCode} }, 950)`],
  ]) {
    await assert.rejects(ask(phase, input, program), /环境核对未通过/)
  }
  const runs = await healthy.launches()
  assert.equal(runs.length, 5)
  const stages = await readFile(join(healthy.folder, 'stages'), 'utf8')
  assert.equal(stages.match(/ 已读初始化 /g)?.length, runs.length)
  const recipients = stages.split('\n').filter(s => s.includes(' 收件 ')).map(s => s.split(' ')[0])
  assert.deepEqual(recipients, [String(runs[0].pid)])
  for (const run of runs) await assert.rejects(access(dirname(run.root)), { code: 'ENOENT' })
})

test('确定的组清理错误暂停当前执行单元，普通超时允许继续，重启后可恢复',
  { timeout: 10_000 }, async t => {
    const affected = await observedLauncher('cleanup-denied')
    const healthy = await observedLauncher('cleanup-healthy')
    const config = { ...launchConfig, executable: affected.path }
    const originalKill = process.kill
    let target: number | undefined
    let denied = 0
    let sent = 0
    process.kill = (pid, signal) => {
      if (target !== undefined && pid === -target && signal === 'SIGKILL') {
        denied++
        throw Object.assign(new Error('SISPACE_R1_SYNTHETIC_SECRET'), { code: 'EPERM' })
      }
      return originalKill(pid, signal)
    }
    const control = {
      signal: new AbortController().signal,
      beforeSend: async () => {
        sent++
        const [launch] = await affected.launches()
        target = launch.pid
        t.after(() => rm(dirname(launch.root), { recursive: true, force: true }))
      },
    }
    try {
      await assert.rejects(runIsolated(config, fixturePrompt('normal'), control), RunnerUnavailable)
    } finally {
      process.kill = originalKill
    }
    const [{ root, pid }] = await affected.launches()
    assert.equal(await isLive(pid), false)
    assert.ok((await lstat(root)).isDirectory())
    assert.equal(denied, 1)
    await assert.rejects(runIsolated(config, fixturePrompt('retry'), control), RunnerUnavailable)
    const alias = join(affected.folder, 'alias.mjs')
    await symlink(affected.path, alias)
    await assert.rejects(runIsolated({ ...config, executable: alias, model: 'another-model' },
      fixturePrompt('recreated'), control), RunnerUnavailable)
    assert.equal((await affected.launches()).length, 1)
    assert.equal(sent, 1)

    const timeoutMs = 800
    const ask = await recoveryQuestions(t, healthy, timeoutMs)
    const start = performance.now()
    await assert.rejects(ask('普通超时轮', { ...input, text: 'timeout' }), /请稍后重试/)
    // 剩余毫秒交给 Node 定时器时会取整，提前报错不能算挂起超时。
    assert.ok(performance.now() - start >= timeoutMs - 2, '普通超时轮在时限前失败')
    const firstRuns = await healthy.launches()
    assert.equal(firstRuns.length, 1)
    const received = await readFile(join(healthy.folder, 'timeout-received'), 'utf8').catch(error => {
      if (error.code === 'ENOENT') assert.fail('普通超时轮初始化通过，但夹具未确认收到问题')
      throw error
    })
    assert.equal(received, String(firstRuns[0].pid), '挂起回执必须来自第一轮进程')
    const { text } = await ask('下一次独立回答', input)
    assert.match(text, /^回答/)
    const healthyRuns = await healthy.launches()
    assert.equal(healthyRuns.length, 2)
    const report = JSON.parse(text.slice(2))
    assert.equal(report.pid, healthyRuns[1].pid)
    assert.equal(report.context.question, input.text)
    assert.notEqual(healthyRuns[0].root, healthyRuns[1].root)
    for (const run of healthyRuns) await assert.rejects(access(dirname(run.root)), { code: 'ENOENT' })

    await rm(dirname(root), { recursive: true })
    const code = `import { runIsolated } from ${JSON.stringify(new URL('../runtime/process.ts', import.meta.url).href)};
      console.log(await runIsolated(${JSON.stringify(config)}, ${JSON.stringify(fixturePrompt('recovered'))}));`
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', code])
    assert.match(stdout, /^回答/)
    const revived = await affected.launches()
    assert.equal(revived.length, 2)
    await assert.rejects(access(dirname(revived[1].root)), { code: 'ENOENT' })
  })

for (const text of [
  'bad-id', 'foreign', 'wrong', 'missing', 'twice', 'other-turn', 'stderr', 'malformed', 'invalid-utf8', 'overflow',
  'approval', 'question', 'tool', 'tool-block', 'interrupted', 'empty', 'oversize',
  'error', 'aborted', 'max-tokens', 'no-end', 'no-idle', 'crash', 'no-shutdown', 'bad-exit', 'tail',
]) {
  test('异常会话拒绝返回内容并隐藏诊断信息 / ' + text, async () => {
    const answer = createAnswer({ executable, timeoutMs: 2500 })
    await assert.rejects(answer({ ...input, text }), { message: '受管助手未能完成本轮回答，请稍后重试' })
  })
}

test('未启用增量扩展的受管进程和离线摘录只返回最终正文，预取消不会启动回调', async () => {
  for (const answer of [createAnswer(), createAnswer({ executable })]) {
    const fragments: string[] = []
    const control = { signal: new AbortController().signal, onText: async (s: string) => { fragments.push(s) } }
    assert.ok((await answer(input, control)).text)
    await assert.rejects(answer(input, { ...control, signal: AbortSignal.abort() }), { name: 'AbortError' })
    assert.deepEqual(fragments, [])
  }
})

test('会话、入队、轮次、步骤、增量序号和正文类型逐项校验，非法片段不能进入回调', async () => {
  const answer = createAnswer({ executable })
  for (const mode of ['foreign', 'receipt', 'turn', 'step', 'gap', 'hidden']) {
    const fragments: string[] = []
    await assert.rejects(answer({ ...input, text: 'delta-' + mode }, {
      signal: new AbortController().signal,
      onText: async delta => { fragments.push(delta) },
    }), /受管助手未能/)
    assert.deepEqual(fragments, [], mode)
  }
})

test('临时片段与最终提交不一致时拒绝整轮，绝不以临时正文替代最终提交', async () => {
  const fragments: string[] = []
  await assert.rejects(createAnswer({ executable })({ ...input, text: 'delta-mismatch' }, {
    signal: new AbortController().signal,
    onText: async delta => { fragments.push(delta) },
  }), /受管助手未能/)
  assert.deepEqual(fragments, ['临时正文'])
})
