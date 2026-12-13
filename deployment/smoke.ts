import {spawn} from 'node:child_process'
import {once} from 'node:events'
import assert from 'node:assert/strict'
import {accessSync, constants} from 'node:fs'
import {setTimeout as delay} from 'node:timers/promises'

assert.equal(process.getuid?.(),1000)
assert.equal(process.getgid?.(),1000)
assert.throws(() => accessSync('server.ts',constants.W_OK))
assert.throws(() => accessSync('.',constants.W_OK))
accessSync('/tmp',constants.W_OK)
const proc = spawn(process.execPath,['server.ts','--demo'], {
  env:{PATH:process.env.PATH, SISPACE_PG_BIN:process.env.SISPACE_PG_BIN, SISPACE_CONTAINER:'demo'}, stdio:['ignore','ignore','inherit'],
})
const closed = once(proc,'close')
const url = 'http://127.0.0.1:4317'
try {
  let ready = false
  for (let attempt=0;attempt<100 && proc.exitCode===null;attempt++) {
    try {
      const res = await fetch(url+'/readyz',{signal:AbortSignal.timeout(1000)})
      if (res.ok && (await res.json()).ok) { ready=true; break }
    } catch { /* 首次启动包含生成临时口令 */ }
    await delay(150)
  }
  assert.ok(ready)
  assert.equal((await fetch(url+'/healthz')).status,200)
  assert.match(await (await fetch(url)).text(),/assets\/.+\.js/)
  assert.equal((await fetch(url+'/api/session')).status,401)
} finally {
  proc.kill('SIGTERM')
  const [code] = await closed
  assert.equal(code,0)
}
console.log('容器内工作台、匿名访问限制、健康、就绪与停服通过。')
