# 可选的单机 PostgreSQL 17

适用于 Linux x86_64 和项目的 Docker Compose 部署。使用已有托管数据库时跳过本文件。这里的数据库禁用 TCP 监听且不发布宿主机端口，应用与维护任务只读挂载共享 Unix socket。业务和服务状态保存在项目的 `pg-data` 命名卷，`pg-socket` 仅用于连接。每个环境使用独立、稳定的 Compose 项目名、配置和数据目录。切换项目名会得到另一套卷。

## 首次启动

先按[容器说明](docker.md)完成应用镜像构建、标签选择、配置目录准备。以下命令在项目根目录运行。保留构建时的 `SISPACE_TAG`。默认数据库镜像为 `postgres:17.12-bookworm`，上线前应核验官方镜像可用性、漏洞及版本来源，可通过 `SISPACE_POSTGRES_IMAGE` 设置已审核的同主版本 Debian 镜像摘要。后续所有应用、探针和停服命令均保留下面两份 Compose 文件，且使用相同项目名。

```sh
set -eu
umask 077
export SISPACE_HOME="${SISPACE_HOME:-/srv/sispace-next}"
export COMPOSE_FILE=compose.yaml:compose.postgres.yaml
docker compose --profile '*' config --quiet
test ! -e "$SISPACE_HOME/postgres"
install -d -m 0700 -o 1000 -g 1000 "$SISPACE_HOME/postgres"
docker compose run --rm --no-deps pg-keys
docker compose up -d --wait postgres
docker compose run --rm pg-init
docker compose run --rm pg-check
docker compose run --rm --no-deps -T setup < "$SISPACE_HOME/postgres/app.url"
```

创建目录时须有设置属主的权限。读取 `app.url` 的维护进程应使用获准的 UID 1000 或具备相应权限，切勿放宽文件权限。配置生成器只接收标准输入中的低权限连接串。若已生成配置，禁止重跑覆盖。由管理员将低权限连接文件内容安全写入企业配置的 `SISPACE_DATABASE_URL`。连接格式固定为 `postgresql://sispace_app:<64位小写十六进制口令>@localhost/sispace?host=%2Fvar%2Frun%2Fpostgresql`。客户端通过 `host` 参数使用本机 socket。

已执行本页命令后，跳过[容器说明](docker.md)第 3 节的重复初始化，只定义该节 B 中带两份配置的 Compose 命令函数。从第 4 节继续填写 OIDC、模型和组织授权，在 PostgreSQL 预登记身份后再启动应用。未经授权请勿接入真实数据。首次验收核对数据库和应用均为 healthy、账号权限、跨租户拒绝和端到端会话。不要直接使用 `docker compose --profile ops up`，这些操作有明确顺序。

## 权限与故障处理

- `pg-keys` 仅接受 UID 1000 的全新空目录，权限 0700。它写出三份独立随机口令 `admin.key`、`owner.key`、`app.key` 和 `app.url`，文件权限 0400。保管每个环境对应的密钥版本。重新生成文件不会修改数据库中已有的角色口令。
- 数据库服务仅挂载 `admin.key`。启动包装程序把该文件复制到容器内存盘并将副本属主设为镜像内的 postgres，再执行官方入口完成目录权限调整和降权。初始化和运行时均要求本地 SCRAM。运行时认证文件仅允许 postgres 和指定库的两个角色连接。数据库健康检查等待正式进程运行，再以管理员口令查询版本、监听地址和认证规则。
- `pg-init` 为专用空库建立两个低权限角色并调用[既有迁移](../postgres/README.md)。`sispace_owner` 负责 schema 和升级，`sispace_app` 只获得业务所需权限。已有业务对象或未知数据库标记会阻止初始化。若在角色提交和业务迁移之间中断，仅可在核实仍是同一已准备空库且密钥匹配时重试。已建成的库改用 `pg-check`。
- `pg-check` 只挂载 `app.key`，验证应用权限、工作区标识、必需字段和真实认证。它会主动用空密码和错误口令各连接一次，认证失败日志是预期结果。拒绝连接、握手失败或超时均不能代替密码校验。应用不挂载管理员或所有者口令，禁止把整个 postgres 目录放进 config、镜像或版本库。
- 健康异常时先检查镜像、挂载、认证、卷和密钥版本。不要删除卷、覆盖密钥或启用 trust。容器内服务启动或切换版本均不会自动执行迁移。

## 备份、升级和回退

关闭入口并停用所有写入者，核实企业、内网、调度和维护进程均已退出，保持数据库可用。对包含 `sispace` 和 `sispace_state` 的专用库执行一次整库导出。以下示例只在受控维护环境运行，`DUMP` 指向加密临时存储上的全新文件。不得启用 shell 跟踪。使用数据库容器内的匹配版本工具，禁止用受 RLS 限制的应用角色备份整库。

```sh
docker compose stop app
# 若启用了内网服务，还要在对应配置下停服
# docker compose --profile lan stop lan
test ! -e "$DUMP"
( set -C; docker compose exec -T postgres sh -ec '
  export PGPASSWORD="$(cat /run/pg-start/admin.key)"
  exec pg_dump -h /var/run/postgresql -U postgres -w -d sispace -Fc
' > "$DUMP" )
docker compose exec -T postgres pg_restore --list < "$DUMP" >/dev/null
```

按[恢复演练](../docs/recovery.md)在同一停服窗口对业务与状态 schema 整库备份、加密和验证。升级前登记原项目、卷、应用及 PostgreSQL 镜像摘要、根依赖锁和官方 DSH 依赖锁、配置与密钥版本及恢复点。先在还原候选卷上依次验证 `docker compose run --rm pg-upgrade` 和 `docker compose run --rm pg-check`，核对低权限读写、业务记录与版本标记。升级使用原对象所有者与应用口令，不挂载超级用户口令。数据库跨主版本迁移需单独规划。

回退时保持原环境隔离。选用新的 `COMPOSE_PROJECT_NAME`、新的 `SISPACE_HOME` 和匹配的应用镜像，核对卷与路径均为新目标。准备新目录并执行首次启动中的 `pg-keys` 和 `up -d --wait postgres`。DBA 从本次新卷的可信管理入口独立记录 PostgreSQL 系统标识、库名和 OID，核对新实例才以 `pg-init` 任务的 `prepare` 模式预建角色。普通初始化会创建业务 schema，不能作为空目标。仅恢复来源和摘要都已核实的自有归档。

### Compose 恢复连接

保留两份 Compose 文件及已核对的项目名。以下函数只改变[恢复手册](../docs/recovery.md#2-恢复到隔离空库)使用的连接方式。使用同一手册的只读识别、空库门禁、阶段重验和恢复写入步骤。宿主的 `DUMP` 指向经认证且摘要一致的明文归档。

<!-- j1-compose-connection -->
```sh
restore_psql() {
  docker compose exec -T postgres sh -ec '
    export PGPASSWORD="$(cat /run/pg-start/admin.key)"
    exec psql -h /var/run/postgresql -U postgres -d sispace "$@"
  ' sh "$@"
}
restore_render() {
  docker compose exec -T postgres pg_restore --exit-on-error --no-publications --no-subscriptions --file=-
}
restore_list() {
  docker compose exec -T postgres pg_restore --list
}
```

使用新 `app.url` 配置恢复环境。身份与账本已在同一归档中。保持入口和所有写入者关闭。旧版候选需要升级时先执行获准版本的 `pg-upgrade`，再按登记标记执行[恢复后门禁与清理](../docs/recovery.md#重验恢复阶段后处理旧登录与排程)。恢复清理将现行资料转待核并移除正式来源和索引。核对回执时区分原提交版本与当前是否生效。执行 `pg-check` 并隔离启动。DBA 核对两个 schema 的标识、所有权、RLS、授权范围与记录数。应用负责人验证登录、撤权与就绪，业务负责人按原键核对私聊、开放接口和动作，并登记快照后仍待查账的窗口。部署负责人核对结果后才批准切流与逐项放行。

密钥、摘要、还原或升级报错时保留原卷和前一份可用备份。隔离故障目标并确认写入进程已停止。继续恢复时使用新的空卷。回退按停服前记录启用匹配的旧镜像、配置和密钥，确认原卷或同恢复点重建的旧版卷可读后再核对回执。切流后如已有写入，先暂停并核对新卷受理记录。禁止在实际部署运行 `docker compose down -v`。

## 验证范围

项目构建时用 PostgreSQL 17 在临时目录执行原生 socket 测试。可在具备 Unix socket 权限的 Linux 主机以非 root 身份运行 `SISPACE_PG_BIN=/usr/lib/postgresql/17/bin npm test -- tests/restore.test.ts tests/pg-container.test.ts`。临时集群内使用真实转储与独立目标库。受控 `ENOSPC` 在目标创建索引时注入 PostgreSQL 写入错误，不消耗磁盘空间。中断只终止本次已进入写入事务的 `pg_restore` 子进程。检查失败目标未提交、原库记录与归档摘要保持一致，再重建空目标。旧版候选在第二套 schema 结构核对失败后回读旧标记、记录和回滚的列变更，再从旧快照恢复到另一个空库升级。

在隔离的 Linux Docker 测试主机执行 `sh deployment/docker-check.sh` 构建当前提交的镜像，再运行 `bash deployment/compose-check.sh`。脚本生成两个随机 Compose 项目、独立目录、口令和数据卷，仅在本机回环地址开放临时端口。

1. 源实例初始化并预登记合成企业账号，检查就绪探针、错误域名拒绝和停服升级。停服后用应用角色写入合成员工、知识换版与撤回、对话、登录、启用中的定时任务及一条执行中记录。私聊、开放接口、动作各保留一笔已完成及一笔待核。
2. 源实例使用 `pg_dump -Fc` 完整导出。无网络容器在内存中使用一次性密钥完成 AES-256-GCM 加密和认证解密，逐字节核对后才向新实例传递归档。该管道只供小型合成样本使用，上限 32 MiB。新实例仅预建角色，以 `pg_restore --single-transaction --exit-on-error` 还原。
3. 停止源数据库，在新实例运行 `pg-check`，仅对演练账号清除旧登录、暂停任务并将执行中记录转为人工核对。确认同一企业身份可重新登录、原对话与新版引用可读、已撤回历史保持隐藏、跨组织读取被拒绝。按原键核对回执，断言新增生成、私聊补发、动作执行及排程均为零，然后验证隔离启动与探针。手册的实例及阶段门禁、故障注入和真实 `SIGKILL` 由前述临时库测试直接执行和验证。

脚本退出时只清理本次新建的测试项目、卷和临时目录。禁止把清理命令用于实际部署。演练不接入真实身份提供方或模型 API。正式上线前仍须在目标隔离环境验证挂载、重启持久化及实际备份的恢复耗时和业务完整性。
