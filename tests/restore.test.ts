import assert from 'node:assert/strict'
import {randomBytes,randomUUID} from 'node:crypto'
import {Readable,Writable} from 'node:stream'
import {test} from 'node:test'
import {Directory} from '../identity/index.ts'
import {PostgresState} from '../postgres/state.ts'
import {sample,transfer,restoreArchive,seal} from './fixtures/restore.ts'
import {testUrl} from './pg-env.ts'

test('容器恢复管道只输出认证后的原始归档，拒绝非法输入、错误密钥和内容篡改', async ()=>{
  const body=Buffer.concat([Buffer.from('PGDMP'),randomBytes(1200000)])
  const key=randomBytes(32)
  const archive=seal(body,key)
  const received:Buffer[]=[]
  const write = async (raw: Buffer) => { received.push(raw) }
  const altered = Buffer.from(archive.data)
  altered[0] ^= 1
  await assert.rejects(restoreArchive(archive,randomBytes(32),write))
  await assert.rejects(restoreArchive({...archive,data:altered},key,write))
  await assert.rejects(restoreArchive({...archive,data:archive.data.subarray(0,-1)},key,write))
  assert.equal(received.length,0)
  async function copy(bytes:Buffer) {
    await transfer(Readable.from([bytes]),new Writable({
      write(chunk,_encoding,done){received.push(chunk);done()},
    }))
  }
  await assert.rejects(copy(Buffer.from('invalid')))
  assert.equal(received.length,0)
  await copy(body)
  assert.ok(Buffer.concat(received).equals(body))
})

test('恢复前后业务核对 / 同库重连验证旧会话、权限、排程和原键',async ()=>{
  const url=testUrl('RESTORE'), tenantId=randomUUID().slice(0,8), subject=randomUUID()
  const dir=new Directory(new PostgresState(url))
  try {
    dir.provisionFederated({tenantId,userId:'fixture'},'合成账号','https://login.example.org',subject)
  } finally { dir.close() }
  const session = await sample(url,'seed',tenantId,subject)
  await sample(url,'verify',tenantId,subject,session)
})
