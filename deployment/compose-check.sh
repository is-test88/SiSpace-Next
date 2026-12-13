#!/usr/bin/env bash
# 只对本次新建的两个临时项目执行。禁止将下方清理步骤用于正式实例。
set -euo pipefail
cd "$(dirname "$0")/.."
export SISPACE_TAG="$(git rev-parse --short=12 HEAD)"
image="sispace-next:$SISPACE_TAG"
test "$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$image")" = "$(git rev-parse HEAD)"

lab=$(mktemp -d "${TMPDIR:-/tmp}/sispace-check-XXXXXXXXXXXX")
project=$(basename "$lab" | tr '[:upper:]' '[:lower:]')
source_port=$((30000 + RANDOM % 9000))
target_port=$((41000 + RANDOM % 9000))
port() {
  case "$1" in
    source) echo "$source_port" ;;
    target) echo "$target_port" ;;
    *) return 1 ;;
  esac
}
dc() {
  local site="$1" listen
  shift
  listen=$(port "$site")
  SISPACE_HOME="$lab/$site" SISPACE_LAN_HOME="$lab/$site/lan" SISPACE_LAN_HOST=10.0.0.8 SISPACE_PORT="$listen" docker compose -p "$project-$site" \
    -f compose.yaml -f compose.postgres.yaml "$@"
}
sandbox() {
  docker run --rm --user 1000:1000 --read-only --network=none --cap-drop ALL \
    --security-opt=no-new-privileges:true "$@"
}
created=()
cleanup() {
  local site status=$?
  # Bash 3.2 在 set -u 下不能直接展开空数组。首次查询失败时只移除父目录。
  for site in ${created[@]+"${created[@]}"}; do
    dc "$site" down -v || status=1
    sandbox --mount "type=bind,src=$lab/$site,dst=/lab" "$image" \
      node -e "for(const name of ['config','postgres','lan'])require('fs').rmSync('/lab/'+name,{recursive:true,force:true})" || status=1
    rmdir "$lab/$site" || status=1
  done
  rmdir "$lab" || status=1
  exit "$status"
}
trap cleanup EXIT

for site in source target; do
  # 同时拒绝同名无标签卷，避免接管已有卷。Docker 查询失败时立即退出。
  existing=$(docker ps -aq --filter "label=com.docker.compose.project=$project-$site")
  test -z "$existing"
  existing=$(docker volume ls -q --filter "name=$project-$site")
  test -z "$existing"
  existing=$(docker network ls -q --filter "name=$project-$site")
  test -z "$existing"
  mkdir "$lab/$site"
  # 父目录仅本次验收账号可进入，内层配置和凭据目录仅容器 UID 1000 可读写。
  chmod 0733 "$lab/$site"
  created+=("$site")
  sandbox --mount "type=bind,src=$lab/$site,dst=/lab" "$image" \
    node -e "for(const name of ['config','postgres','lan'])require('fs').mkdirSync('/lab/'+name,{mode:0o700})"
done

prepare() {
  local site="$1"
  dc "$site" run -T --rm --no-deps pg-keys
  dc "$site" up -d --wait --wait-timeout 180 postgres
  if [[ "$site" == source ]]; then
    dc source run -T --rm --no-deps pg-init
    dc source run -T --rm --no-deps pg-check
  else
    # 新卷仅预建两个角色，业务对象由 pg_restore 还原。
    dc target run -T --rm --no-deps pg-init node deployment/pg-container.ts prepare
  fi
  # 通过仅限本次初始化进程的管道注入应用连接串，不向日志输出。
  sandbox --log-driver=none --mount "type=bind,src=$lab/$site/postgres/app.url,dst=/run/app.url,readonly" \
    "$image" cat /run/app.url |
    dc "$site" run -T --rm --no-deps setup
  dc "$site" run -T --rm --no-deps setup node --input-type=module - <<'JS'
import {readFileSync,writeFileSync} from 'node:fs'
for(const name of ['enterprise','models']) {
  const path='/run/sispace/'+name+'.json'
  const data=JSON.parse(readFileSync(path,'utf8'))
  if(name==='enterprise'){
    if(!data.SISPACE_DATABASE_URL) throw Error()
    data.SISPACE_OIDC_CLIENT_ID='synthetic'
    data.SISPACE_OIDC_CLIENT_SECRET='fixture-only'
  } else data.models[0].model='test'
  writeFileSync(path,JSON.stringify(data))
}
writeFileSync('/run/sispace/model.key','fixture-only')
JS
}
probe() {
  local site="$1" url
  url="http://127.0.0.1:$(port "$site")"
  dc "$site" run -T --rm --no-deps app node deployment/enterprise.ts check
  dc "$site" up -d --no-build --wait --wait-timeout 120 app
  curl --noproxy '*' -fsS --max-time 15 -H 'Host: portal.example.org' "$url/readyz" | grep -q '"ok":true'
  test "$(curl --noproxy '*' -sS --max-time 15 -o /dev/null -w '%{http_code}' -H 'Host: wrong.example.org' "$url/healthz")" = 403
  dc "$site" stop app
}

# 单独使用内网入口，无宿主机端口。通过同一套 Compose 的 socket 登录应用角色。
probe_lan() {
  sandbox --mount "type=bind,src=$lab/source/postgres/app.url,dst=/run/app.url,readonly" \
    --mount "type=bind,src=$lab/source/lan,dst=/lab" "$image" node -e "
    const fs=require('fs')
    fs.mkdirSync('/lab/config',{mode:0o700})
    fs.writeFileSync('/lab/config/database.url',fs.readFileSync('/run/app.url'),{mode:0o600,flag:'wx'})"
  dc source run -T --rm --no-deps lan node --input-type=module - <<'JS'
import {spawn,execFileSync} from 'node:child_process'
import {once} from 'node:events'
import {strict as assert} from 'node:assert'
const child=spawn(process.execPath,['server.ts','--team'],{stdio:['ignore','pipe','inherit']})
const stopped=once(child,'close')
const timer=setTimeout(()=>child.kill('SIGKILL'),30000)
try {
  await Promise.race([once(child.stdout,'data'),stopped.then(()=>{throw Error('内网启动失败')})])
  execFileSync(process.execPath,['deployment/health.ts','--lan'],{timeout:12000,stdio:'inherit'})
} finally {
  child.kill('SIGTERM')
  const [status]=await stopped
  clearTimeout(timer)
  assert.equal(status,0)
}
JS
  echo '正式 HTTP 入口使用同一 Compose 内 PostgreSQL 的启动与就绪检查通过。'
}

prepare source
probe_lan
printf 'fixture-01\n' | dc source run --rm -T --no-deps app node identity/admin.ts sso-create north fixture '合成账号'
probe source
dc source run -T --rm --no-deps pg-upgrade
dc source run -T --rm --no-deps pg-check
probe source
dc source run -T --rm --no-deps app node tests/fixtures/restore.ts seed
echo '源实例的身份、端口、停服升级及合成业务写入检查通过。'

prepare target
# 以管理员身份导出含强制行级策略的工作区和服务状态。合成小归档仅经进程内存传递。
# 无网络容器在输出前完成整份加密、认证解密和字节比对。
dc source exec -T postgres sh -ec '
  export PGPASSWORD="$(cat /run/pg-start/admin.key)"
  exec pg_dump -h /var/run/postgresql -U postgres -w -d sispace -Fc
' </dev/null |
  sandbox -i --log-driver=none "$image" node tests/fixtures/restore.ts transfer |
  dc target exec -T postgres sh -ec '
    export PGPASSWORD="$(cat /run/pg-start/admin.key)"
    exec pg_restore -h /var/run/postgresql -U postgres -w -d sispace --single-transaction --exit-on-error
  '
dc source stop postgres
dc target run -T --rm --no-deps pg-check
dc target run -T --rm --no-deps app node tests/fixtures/restore.ts verify
probe target
echo '新卷已通过转储还原、低权限回读、旧登录失效、计划暂停、在途任务转人工核对、会话隔离及启动检查。'
