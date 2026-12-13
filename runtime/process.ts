import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, realpath, rm, rmdir, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import type { AnswerControl } from '../contracts.ts'
import { exchange } from './protocol.ts'

export type Launch = {
  executable: string
  model: string
  provider: string
  timeoutMs: number
  transport?: import('../gateway/transport.ts').Transport
}

const gatewayEntry = fileURLToPath(new URL('../gateway/child.mjs', import.meta.url))
const heldUnits = new Set<string>()

export class RunnerUnavailable extends Error {
  constructor(cause?: unknown) {
    super('DSH execution unit is paused', { cause })
  }
}

type PinnedDirectory = { path: string; handle: FileHandle }

async function pinDirectory(path: string): Promise<PinnedDirectory> {
  return { path, handle: await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW) }
}

async function verifyDirectory({ path, handle }: PinnedDirectory) {
  const original = await handle.stat({ bigint: true })
  const current = await lstat(path, { bigint: true })
  if (!current.isDirectory() || current.dev !== original.dev || current.ino !== original.ino ||
    current.uid !== BigInt(process.getuid!()) || (current.mode & 0o777n) !== 0o700n) {
    throw new Error('DSH workspace identity changed')
  }
}

async function releaseDirectories(parent: PinnedDirectory | undefined, workspace: PinnedDirectory | undefined,
  root: string | undefined, remove: boolean) {
  try {
    if (!remove) return
    if (!parent || (root && !workspace)) throw new Error('DSH workspace identity unavailable')
    await verifyDirectory(parent)
    if (workspace) {
      await verifyDirectory(workspace)
      await rm(workspace.path, { recursive: true, maxRetries: 2 })
    }
    await verifyDirectory(parent)
    await rmdir(parent.path)
  } finally {
    await Promise.all([workspace?.handle.close(), parent?.handle.close()])
  }
}

async function bounded<T>(task: Promise<T>, ms: number, onTimeout = () => new Error('DSH deadline exceeded')) {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(onTimeout()), ms)
  })
  try { return await Promise.race([task, timeout]) }
  finally { clearTimeout(timer) }
}

async function run(config: Launch, prompt: string, root: string, deadline: number,
  assertAvailable: () => void, hold: (reason: unknown) => RunnerUnavailable, control?: AnswerControl) {
  const cwd = join(root, 'work')
  const env = {
    PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: join(root, 'home'),
    DSH_HOME: join(root, 'dsh'), TMPDIR: join(root, 'tmp'),
  }
  await Promise.all([cwd, env.HOME, env.DSH_HOME, env.TMPDIR].map(dir => mkdir(dir, { mode: 0o700 })))
  const remaining = deadline - performance.now()
  if (remaining <= 0) throw new Error('DSH launch timed out')

  const stop = new AbortController()
  const signal = control ? AbortSignal.any([stop.signal, control.signal]) : stop.signal
  signal.throwIfAborted()
  assertAvailable()
  const args = config.transport ? [gatewayEntry, config.model] : []
  const child = spawn(config.transport ? process.execPath : config.executable, args, {
    cwd, env, shell: false, detached: true,
    stdio: config.transport ? ['pipe', 'pipe', 'ignore', 'pipe', 'pipe'] : ['pipe', 'pipe', 'ignore'],
  })
  const request = child.stdio[4] as Readable | undefined
  const response = child.stdio[3] as Writable | undefined
  const stopped = Promise.withResolvers<never>()
  let failed = false
  let didClose = false
  let groupCleanupStarted = false
  let groupCleanupError: RunnerUnavailable | undefined
  const closed = new Promise<boolean>(resolve => {
    child.once('close', (code, signal) => {
      didClose = true
      resolve(code === 0 && signal === null)
    })
  })
  function stopGroup() {
    if (groupCleanupStarted || child.pid === undefined) return
    groupCleanupStarted = true
    try { process.kill(-child.pid, 'SIGKILL') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        groupCleanupError = hold(error)
      }
    }
  }

  function terminate() {
    if (failed) return
    failed = true
    stopGroup()
    stop.abort()
    stopped.reject(new Error('DSH stopped'))
    for (const pipe of child.stdio) pipe?.destroy()
  }

  // The leader can exit while a descendant is alive or still holds a pipe.
  // Signal the group at exit and let the protocol consume the buffered frames.
  child.once('exit', () => {
    stopGroup()
    if (groupCleanupError) terminate()
  })
  child.on('error', terminate)
  for (const pipe of child.stdio) pipe?.on('error', terminate)
  signal.addEventListener('abort', terminate, { once: true })
  async function answer() {
    const [text] = await Promise.all([
      exchange(child.stdin!, child.stdout!, cwd, prompt, config.provider, config.model,
        { signal, onText: control?.onText, beforeSend: control?.beforeSend }),
      Promise.resolve().then(() => {
        signal.throwIfAborted()
        return config.transport?.(request!, response!, prompt, { signal, beforeSend: control?.beforeSend })
      }),
    ])
    if (!await closed || failed) throw new Error('DSH process did not close normally')
    return text
  }
  try {
    return await bounded(Promise.race([answer(), stopped.promise]), remaining)
  } finally {
    signal.removeEventListener('abort', terminate)
    stop.abort()
    if (!didClose) {
      // Darwin can reject a group signal between stdout EOF and reaping the
      // leader. Give exit first chance to signal the group, never treating EOF
      // as proof of exit. The fallback shares the existing close deadline.
      let fallback: NodeJS.Timeout | undefined
      const grace = Math.min(20, deadline - performance.now())
      if (process.platform === 'darwin' && child.stdout?.readableEnded &&
        !groupCleanupStarted && !failed && grace > 0) {
        fallback = setTimeout(terminate, grace)
      } else {
        terminate()
      }
      child.unref()
      try { await bounded(closed, 2000) }
      catch (error) { terminate(); throw hold(error) }
      finally { clearTimeout(fallback) }
    }
    if (groupCleanupError) throw groupCleanupError
  }
}

async function withWorkspace(config: Launch, prompt: string, control?: AnswerControl) {
  control?.signal.throwIfAborted()
  const deadline = performance.now() + config.timeoutMs
  // Routes through the gateway all run the same child entry and share its isolation boundary.
  const unit = config.transport ? gatewayEntry : 'launcher:' + await bounded(realpath(config.executable), config.timeoutMs)
  function assertAvailable() {
    if (heldUnits.has(unit)) throw new RunnerUnavailable()
  }
  let cleanupUnsafe = false
  function hold(reason: unknown) {
    cleanupUnsafe = true
    heldUnits.add(unit)
    return new RunnerUnavailable(reason)
  }

  async function execute() {
    const parentPath = await mkdtemp(join(resolve(tmpdir()), 'sispace-'))
    let parent: PinnedDirectory | undefined
    let workspace: PinnedDirectory | undefined
    let root: string | undefined
    try {
      parent = await pinDirectory(parentPath)
      await verifyDirectory(parent)
      root = await mkdtemp(join(parent.path, 'run-'))
      workspace = await pinDirectory(root)
      return await run(config, prompt, root, deadline, assertAvailable, hold, control)
    } finally {
      try {
        await releaseDirectories(parent, workspace, root, !cleanupUnsafe)
      } catch (error) {
        throw hold(error)
      }
    }
  }
  assertAvailable()
  return bounded(execute(), deadline - performance.now() + 8000,
    () => hold(new Error('DSH cleanup deadline exceeded')))
}

export function runIsolated(config: Launch, prompt: string, control?: AnswerControl) {
  return withWorkspace(config, prompt, control)
}
