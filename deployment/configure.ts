import {lstatSync, readFileSync, realpathSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'

// 仅首次创建未配置模板。数据库地址来自标准输入，仅写入受限的企业配置。
export function initialize(dir: string, input: string) {
  const url = input.replace(/\r?\n$/, '')
  const stat = lstatSync(dir)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700 || realpathSync(dir) !== dir)
    throw Error('配置目录须为运行账号所有且权限 0700')
  if (url && !/^postgresql:\/\/sispace_app:[a-f0-9]{64}@localhost\/sispace\?host=%2Fvar%2Frun%2Fpostgresql$/.test(url))
    throw Error('预置仅接受配套应用连接文件')
  const configs = {
    'enterprise.json': {
      SISPACE_PUBLIC_ORIGIN: 'https://portal.example.org',
      SISPACE_OIDC_ISSUER: 'https://login.example.org',
      SISPACE_OIDC_CLIENT_ID: '',
      SISPACE_OIDC_CLIENT_SECRET: '',
      SISPACE_DATABASE_URL: url,
      SISPACE_MODEL_CATALOG_FILE: '/run/sispace/models.json',
    },
    'models.json': {defaultModelId:'general',models:[{id:'general', name:'通用问答', organizations:['north'],
      protocol:'chat-completions', endpoint:'https://models.example.org/v1/chat/completions', model:'',
      keyFile:'/run/sispace/model.key'}]},
    'model.key': '',
  }
  for (const file of Object.keys(configs)) {
    if (lstatSync(join(dir,file),{throwIfNoEntry:false})) throw Error('路径已占用')
  }
  for (const [file, value] of Object.entries(configs)) {
    writeFileSync(join(dir,file), typeof value === 'string' ? value : JSON.stringify(value,null,2)+'\n',
      {mode:0o600,flag:'wx'})
  }
}
if (import.meta.main) {
  process.umask(0o077)
  try {
    initialize('/run/sispace',readFileSync(0,'utf8'))
    console.log('已生成配置模板，请填写企业登录、模型与数据库信息并检查权限。')
  } catch {
    console.error('未完成初始化。请核对路径、权限、已有文件及输入来源，禁止覆盖现有配置。')
    process.exitCode=1
  }
}
