// 只在 check-postgres 创建的临时集群中克隆已迁移、未写入业务数据的模板。
// 每次重开必须复用同一 URL。普通业务调用只拿无建库权限的应用角色。
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Client } from 'pg'
import { testUrl } from './pg-env.ts'

function fixture() {
  const url = new URL(testUrl())
  const key = url.username.slice('pgunit_'.length)
  const secret = process.env.SISPACE_PG_FIXTURE_KEY
  if (!secret || !/^[a-f0-9]{48}$/.test(secret)) throw Error('需要本轮测试的临时建库账号')
  url.username = 'fixture_' + key
  url.password = secret
  return { url, template: 'blank_' + key }
}

export function freshUrl() {
  const app = new URL(testUrl())
  const name = 'case_' + randomBytes(12).toString('hex')
  execFileSync(process.execPath, [fileURLToPath(import.meta.url),name], {timeout: 15000})
  app.pathname = '/' + name
  return app.href
}

// 仅用于模拟早期数据缺项及核对数据库约束，不向被测应用传递属主连接。
export async function fixtureOwner(address: string) {
  const { url } = fixture()
  const name = new URL(address).pathname
  if (!/^\/case_[0-9a-f]{24}$/.test(name)) throw Error('只允许操作隔离样本')
  url.pathname = name
  const db = new Client({connectionString:url.href})
  await db.connect()
  try {
    await db.query('SET search_path = sispace_state, pg_catalog, pg_temp')
    return db
  } catch (error) {
    await db.end()
    throw error
  }
}

if (import.meta.main) {
  const name = process.argv[2]
  if (!/^case_[0-9a-f]{24}$/.test(name)) throw Error('无效的临时库名')
  const { url, template } = fixture()
  url.pathname = '/postgres'
  const db = new Client({connectionString:url.href})
  await db.connect()
  try { await db.query('CREATE DATABASE ' + name + ' TEMPLATE ' + template) }
  finally { await db.end() }
  const owner = await fixtureOwner(new URL('/' + name,url).href)
  try { await owner.query("UPDATE realm SET namespace=replace(gen_random_uuid()::text || gen_random_uuid()::text,'-','')") }
  finally { await owner.end() }
}
