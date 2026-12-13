import { lstatSync, readFileSync, realpathSync } from 'node:fs'

export function databaseUrl(raw: string | undefined) {
  const db = URL.parse(raw ?? '')
  const local = db && ['127.0.0.1', '[::1]'].includes(db.hostname)
  const socket = /^postgresql:\/\/sispace_app:[a-f0-9]{64}@localhost\/sispace\?host=%2Fvar%2Frun%2Fpostgresql$/.test(raw ?? '')
  if (!raw || !db || !['postgres:', 'postgresql:'].includes(db.protocol) || !db.hostname || !db.password ||
      !/^[a-z][a-z0-9_]{0,62}$/.test(db.username) || db.username === 'postgres' ||
      !/^\/[a-zA-Z0-9_-]+$/.test(db.pathname) || db.hash || /[\x00-\x20\x7f]/.test(raw) ||
      !(db.search === '?sslmode=verify-full' || local && !db.search || socket)) {
    throw Error('需要受管的 PostgreSQL 连接和独立低权限账号。')
  }
  return raw
}

export function databaseFile(path: string) {
  const file = lstatSync(path)
  if (realpathSync(path) !== path || !file.isFile() || file.nlink !== 1 || file.uid !== process.getuid?.() ||
      file.mode & 0o077 || file.size === 0 || file.size > 8192) throw Error('PostgreSQL 凭据文件权限不符。')
  return databaseUrl(readFileSync(path,'utf8').replace(/\r?\n$/, ''))
}
