export function testUrl(suite: 'TEST' | 'CALENDAR' | 'RESTORE' = 'TEST'): string {
  if (process.env.SISPACE_PG_TEST !== '1') throw new Error('需显式启用 PostgreSQL 临时库测试')
  const url = process.env['SISPACE_PG_' + suite + '_URL'] ?? ''
  // 专用本机临时库必须由测试环境预先创建和迁移。绝不读取生产连接变量。
  const parsed = new URL(url)
  const match = /^\/sispace_test_([a-z0-9]{6,32})$/.exec(parsed.pathname)
  if (!match || parsed.username !== 'pgunit_' + match[1] || parsed.hostname !== '127.0.0.1' ||
    !parsed.port || parsed.port === '5432' || !parsed.password || parsed.search || parsed.hash ||
    !['postgres:', 'postgresql:'].includes(parsed.protocol)) throw new Error('请使用专用本机测试库')
  return url
}
