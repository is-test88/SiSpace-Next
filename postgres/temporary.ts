// 本机体验、团队演示和自动验收统一在随机端口新建集群。没有接受现有库地址的入口。
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { closeSync, constants, existsSync, fstatSync, openSync, readSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client } from 'pg'
import { migrate } from './migrate.ts'

async function ephemeralPort() {
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const address = socket.address()
  await new Promise<void>(resolve => socket.close(() => resolve()))
  if (!address || typeof address === 'string' || address.port === 5432) throw new Error('无法选用临时端口')
  return address.port
}

// PG17 C locale。仅提取本次 shutdown 检查点；缺失或截断的行不能证明同步已经开始。
export function shutdownEvidence(log: string) {
  let stage = 'unknown'
  let postmaster: string | undefined
  let checkpointer: string | undefined
  let timing = {}
  // %n 是墙钟。只从本轮请求开始累计连续、非倒退的标记，缺段后不再拼接。
  let marks: number[] = []
  function advance(index: number, time: number, next: string) {
    stage = next
    if (marks.length === index && time >= marks[index-1]) marks.push(time)
    else marks = []
  }
  for (const line of log.split('\n').slice(0,-1)) {
    const match = /^\[(\d+)\] (?:(\d{1,12}\.\d{3}) )?LOG:  (.*)$/.exec(line)
    if (!match) continue
    const [,pid,stamp,message] = match
    const time = stamp ? Number(stamp.replace('.','')) : NaN
    if (message === 'received fast shutdown request') {
      postmaster = pid
      checkpointer = undefined
      timing = {}
      marks = stamp ? [time] : []
      stage = 'requested'
    } else if (message === 'aborting any active transactions' && stage === 'requested' && pid === postmaster) {
      advance(1,time,'aborting')
    } else if (message === 'shutting down') {
      checkpointer = pid
      timing = {}
      advance(2,time,'shutting-down')
    } else if (message.startsWith('checkpoint starting:')) {
      timing = {}
      if (!/^checkpoint starting: shutdown(?: |$)/.test(message)) {
        checkpointer = undefined
        marks = []
        stage = 'unknown'
        continue
      }
      if (stage === 'shutting-down' && pid !== checkpointer) continue
      checkpointer = pid
      advance(3,time,'checkpoint-started')
    } else if (stage === 'checkpoint-started' && pid === checkpointer && message.startsWith('checkpoint complete:')) {
      advance(4,time,'checkpoint-complete')
      const fields = /write=(\d{1,8}\.\d{3}) s, sync=(\d{1,8}\.\d{3}) s, total=(\d{1,8}\.\d{3}) s; sync files=(\d{1,10}), longest=(\d{1,8}\.\d{3}) s,/.exec(message)
      if (fields) {
        const ms = (value:string) => Math.round(Number(value)*1000)
        timing = {writeMs:ms(fields[1]),syncMs:ms(fields[2]),totalMs:ms(fields[3]),syncFiles:Number(fields[4]),longestMs:ms(fields[5])}
      }
    } else if (message === 'database system is shut down' && (!postmaster || pid === postmaster)) {
      advance(5,time,'shutdown-logged')
    }
  }
  const names = ['requestToAbortMs','abortToShutdownMs','shutdownToCheckpointMs','checkpointToCompleteMs','completeToExitLogMs']
  const segments = Object.fromEntries(marks.slice(1).map((time,i) => [names[i],time-marks[i]]))
  return {stage,...timing,...segments}
}

// 诊断只读本次集群的普通文件。读不到时不改变原停库判定。
function snapshot(path: string, limit: number) {
  const fd = openSync(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) throw Error()
    const offset = Math.max(0,info.size-limit)
    const bytes = Buffer.alloc(info.size-offset)
    const count = readSync(fd,bytes,0,bytes.length,offset)
    const partial = count !== bytes.length || fstatSync(fd).size !== info.size
    return {text:bytes.toString('utf8',0,count),partial,truncated:offset > 0}
  } finally { closeSync(fd) }
}

export function readShutdown(path: string) {
  try {
    const {text,partial,truncated} = snapshot(path,65536)
    const lines = truncated ? text.slice(text.indexOf('\n')+1) : text
    if (partial) return {stage:'unknown',logState:'changed',logTruncated:truncated}
    const logState = !text ? 'empty' : !text.endsWith('\n') ? 'partial-line' : 'complete-lines'
    return {logState,logTruncated:truncated,...shutdownEvidence(lines)}
  } catch { return {stage:'unavailable',logState:'unavailable'} }
}

export function pidFileState(folder: string) {
  try {
    const {text,partial,truncated} = snapshot(join(folder,'postmaster.pid'),4096)
    const lines = text.split('\n')
    if (partial || truncated || !/^[1-9]\d*$/.test(lines[0]) || lines.length < 9) return 'unknown'
    const state = lines[7].trimEnd()
    return ['starting','ready','standby','stopping'].includes(state) ? state : 'unknown'
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unavailable'
  }
}

export async function withClusterCleanup(run: () => Promise<void>, close: () => void) {
  try { await run() }
  catch (first) {
    try { close() }
    catch (stop) { throw new AggregateError([first,stop],'验收和临时 PostgreSQL 停库均失败') }
    throw first
  }
  close()
}

export async function temporaryCluster(acceptance?: 'source' | 'installed') {
  const port = await ephemeralPort()
  const root = mkdtempSync(join(tmpdir(), 'sispace-pg-'))
  const log = join(root,'server.log')
  const folder = join(root,'data')
  const pwFile = join(root,'password')
  const host = '127.0.0.1:' + port
  const admin = randomBytes(24).toString('hex')
  const bootstrap = 'postgres://provision:' + admin + '@' + host + '/'
  const bin = process.env.SISPACE_PG_BIN
  const env = {PATH:process.env.PATH, LANG:'C', LC_ALL:'C', HOME:root}
  const run = (name: string, args: string[]) => execFileSync(bin ? resolve(bin,name) : name, args,
    {env, stdio:['ignore','ignore',acceptance ? 'pipe' : 'inherit']})
  const ctl = (...args:string[]) => run('pg_ctl',['-D',folder,'-w','-t','20',...args])
  let phase: 'empty' | 'starting' | 'ready' | 'closed' = 'empty'
  function interrupted() { process.exit(1) }
  function detach() {
    process.off('SIGINT',interrupted)
    process.off('SIGTERM',interrupted)
  }
  function close() {
    if (phase === 'closed') return
    detach()
    process.off('exit',close)
    // pg_ctl 可能等待超时，但 postmaster 仍在启动。未确认停妥时保留本次目录。
    if (phase !== 'empty') {
      const start = performance.now()
      let outcome = phase === 'starting' ? 'status-failed' : 'stop-failed'
      try {
        if (phase === 'starting') ctl('status')
        outcome = 'stop-failed'
        ctl('-m','fast','stop')
        outcome = 'pid-remains'
        if (existsSync(join(folder,'postmaster.pid'))) throw Error()
        outcome = 'stopped'
      } catch (error) {
        if (acceptance && outcome === 'stop-failed' && error instanceof Error && 'stderr' in error &&
            Buffer.isBuffer(error.stderr) && error.stderr.includes('server does not shut down')) outcome = 'stop-timeout'
        throw Error('无法确认临时 PostgreSQL 已停止。请核对本次临时目录 ' + root)
      } finally {
        if (acceptance) {
          const elapsedMs = Math.round(performance.now()-start)
          const pidFile = outcome === 'stopped' ? undefined : pidFileState(folder)
          console.error('PG shutdown',JSON.stringify({acceptance,elapsedMs,outcome,pidFile,...readShutdown(log)}))
        }
      }
    }
    rmSync(root,{recursive:true,force:true})
    phase = 'closed'
  }
  process.once('exit',close)
  process.once('SIGINT',interrupted)
  process.once('SIGTERM',interrupted)
  try {
    writeFileSync(pwFile,admin+'\n',{mode:0o600})
    run('initdb',['-D',folder,'--no-locale','--encoding=UTF8','-U','provision','--pwfile',pwFile,'--auth=scram-sha-256'])
    rmSync(pwFile)
    phase = 'starting'
    const diagnostic = acceptance ? " -c log_line_prefix='[%p] %n ' -c log_checkpoints=on" : ''
    ctl('-l',log,'-o',"-h 127.0.0.1 -p " + port + " -k '' -c shared_buffers=16MB" + diagnostic,'start')
    phase = 'ready'
    return {bootstrap,host,env,bin,close,detach}
  } catch {
    const failure = Error('无法创建临时 PostgreSQL。请使用非 root 用户，安装 PostgreSQL 17 并检查 SISPACE_PG_BIN。')
    try { close() }
    catch (stop) {
      if (acceptance) throw new AggregateError([failure,stop],'临时 PostgreSQL 启动和停库均失败')
      throw stop
    }
    throw failure
  }
}

export async function temporaryWorkspace() {
  const cluster = await temporaryCluster()
  try {
    const pass = randomBytes(24).toString('hex')
    const db = new Client({connectionString:cluster.bootstrap+'postgres'})
    await db.connect()
    try {
      await db.query("CREATE ROLE demo_app LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '" + pass + "'")
      await db.query('CREATE DATABASE demo')
    } finally { await db.end() }
    await migrate(cluster.bootstrap+'demo','demo_app')
    return {connection:'postgres://demo_app:'+pass+'@'+cluster.host+'/demo',close:cluster.close,detach:cluster.detach}
  } catch {
    cluster.close()
    throw Error('临时 PostgreSQL 初始化失败，请检查本机数据库工具。')
  }
}
