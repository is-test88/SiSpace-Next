// 从干净 Git 提交制作单机版。全程不操作 current、业务数据、服务或真实模型。
import {execFileSync} from 'node:child_process'
import {existsSync, lstatSync, mkdtempSync, realpathSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {isAbsolute, join, sep} from 'node:path'
import {fileURLToPath} from 'node:url'
import {digest} from './release.ts'

const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)))

export function destination(base: string, label: string) {
  if (!base || !isAbsolute(base) || !label || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(label) || label === 'current')
    throw Error('请提供独立的绝对目录和未用过的发布标签')
  const dir = realpathSync(base)
  const stat = lstatSync(dir)
  if (dir === root || dir.startsWith(root + sep) || !stat.isDirectory() || (stat.mode & 0o022)
      || lstatSync(join(dir,label),{throwIfNoEntry:false}))
    throw Error('请检查发布目录的路径、权限或同名文件')
  return dir
}

function prepare() {
  if (process.argv.length !== 4) throw Error('用法为 node deployment/prepare.ts <绝对目录> <新标签>')
  const label = process.argv[3]
  const base = destination(process.argv[2], label)
  if (process.platform !== 'linux' || process.arch !== 'x64' || process.versions.node !== '24.24.0' ||
      process.getuid?.() === 0 || !(process.report.getReport() as {header?:{glibcVersionRuntime?:string}}).header?.glibcVersionRuntime)
    throw Error('需要非 root 的 Linux x64 glibc 构建环境及 Node.js 24.24.0')
  const env: NodeJS.ProcessEnv = {PATH: process.env.PATH, HOME: process.env.HOME, LANG:'C', LC_ALL:'C'}
  for (const key of ['SISPACE_PG_BIN','npm_config_offline','npm_config_cache','npm_config_registry','NODE_EXTRA_CA_CERTS'])
    if (process.env[key]) env[key] = process.env[key]
  const bin = env.SISPACE_PG_BIN
  for (const tool of ['git','openssl','npm','initdb','pg_ctl','postgres']) {
    const path = bin && ['initdb','pg_ctl','postgres'].includes(tool) ? join(bin,tool) : tool
    execFileSync(path, tool === 'openssl' ? ['version'] : ['--version'], {env,stdio:'ignore'})
  }
  const work = mkdtempSync(join(tmpdir(),'sispace-build-'))
  const source = join(work,'source')
  const capture = (cwd: string,...args:string[]) => JSON.parse(execFileSync(process.execPath,args,
    {env,cwd,encoding:'utf8',maxBuffer:8*1024*1024,stdio:['ignore','pipe','inherit']}))
  const npm = (...args:string[]) => execFileSync('npm',args,{cwd:source,env,stdio:'inherit'})
  try {
    const info = capture(root,'scripts/source-release.mjs','--export',source)
    npm('run','check:source')
    for (const dir of ['.','runtime/official']) {
      npm('ci','--ignore-scripts','--no-audit','--no-fund','--include=dev','--include=optional','--prefix',dir)
    }
    npm('run','check:integration')
    if (capture(source,'scripts/source-release.mjs').digest !== info.digest) throw Error('构建过程中源码发生变化')
    const result = capture(source,'deployment/release.ts','stage',base,label)
    const staged = join(base,label)
    if (!existsSync(join(staged,'dist/index.html')) || result.sha256 !== digest(staged) ||
        capture(staged,'scripts/source-release.mjs').digest !== info.digest) throw Error('制品复核失败')
    execFileSync(process.execPath,['scripts/check-postgres.ts','--installed'],{env,cwd:staged,stdio:'inherit'})
    if (result.sha256 !== digest(staged)) throw Error('验收过程中制品内容发生变化')
    console.log(JSON.stringify({commit:info.commit,sourceDigest:info.digest,...result}))
  } finally {
    rmSync(work,{recursive:true,force:true})
  }
}

if (import.meta.main) {
  try { prepare() }
  catch (e) {
    console.error('制备失败，不得切换版本。', e instanceof Error ? e.message : '')
    process.exitCode = 1
  }
}
