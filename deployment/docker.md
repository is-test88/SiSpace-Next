# 用 Docker Compose 部署 SiSpace Next

面向单台 Linux x86_64 主机。应用通过同机 HTTPS 代理提供企业登录与工作台。可以接已有 PostgreSQL，也可在同一 Compose 项目运行独立的 PostgreSQL 17。企业模式需要 OIDC 和受信远程模型 API。没有 OIDC 的组织可使用[正式内网 HTTP 入口](#6-正式内网-http-部署)。两个正式入口使用相同的 PostgreSQL 存储架构。

## 1. 构建和核验

使用普通发布账号、Git、Docker Engine 28 或更高版本、启用 BuildKit 的 Compose v2。本文示例按标准 Linux Docker 用户映射编写。采用 rootless 或 UID 映射时请先确认容器内用户 1000 对应的宿主机属主。镜像在 Linux amd64 环境构建与验证。建议直接在目标架构的受控构建机制作。

```sh
git clone --single-branch --branch main https://github.com/is-test88/SiSpace-Next.git
cd SiSpace-Next
git rev-parse HEAD
# 与交付记录核对。如主线已继续更新，先 checkout --detach 到受审的完整提交。
sh deployment/docker-check.sh
export SISPACE_TAG="$(git rev-parse --short=12 HEAD)"
export SISPACE_HOME=/srv/sispace-next
```

脚本会要求工作区干净，校验两份 Compose，按提交短号构建正式镜像和独立的 `sispace-next-demo` 镜像并核对正式镜像标签，在无外部网络、只读根文件系统和无业务挂载的临时容器内启动演示并测试健康、工作台与匿名访问。首次构建需访问 Docker 镜像、Debian 与 npm 源。镜像构建阶段要求通过 TypeScript、官方 DSH、合成模型与登录、专用临时数据库、Unix socket、运行包回归。镜像中无业务数据、私钥、组织账号、Git 历史或模型权重。记录 Git 完整提交、镜像 ID、所用基础镜像摘要和配置版本。

在可运行 Docker 的隔离 Linux 主机执行 `bash deployment/compose-check.sh` 可以复测配套数据库、合成企业身份预登记、挂载与健康、错误 Host 拒绝、停服升级和重启。同时演练 [pg_dump、成套加密与新卷还原](postgres.md)，停掉源库再核对目标实例。脚本仅清理它自己临时创建的随机项目、测试卷和合成数据。不需要企业密钥，须使用本机 Docker daemon 及刚构建的镜像。

正式应用镜像不安装 PostgreSQL 服务端工具。演示镜像把独立临时集群放在 384 MiB 的 /tmp 内存盘，不挂载业务卷。无企业配置时可在 Docker 主机本地执行 `docker compose run --rm --no-deps --service-ports demo`，在 `http://127.0.0.1:4317` 登录。四个临时密码仅在此次终端显示，关闭即失效。操作演示后先停止演示再继续部署。不要将演示入口或容器网络暴露给其他人。

GitHub Actions 在 `main` 和 `feat/**` 的推送上运行镜像、Chrome 和 Compose 验收。若需本机复测浏览器步骤，请在隔离验收机安装 Chrome、匹配的 ChromeDriver 和 Node.js，保持回环端口 4317 空闲并在镜像检查后执行 `node tests/browser-smoke.mjs`。此步骤使用合成演示团队，核对 1280×720、1600×900 两档 PC 窗口的登录、中文输入、键盘发送、换版、历史及新版检索。

## 2. 隔离配置与数据

以下目录放在仓库和镜像之外。首次安装由主机管理员创建，已有实例先确认原挂载与备份，不要重新初始化。容器内 `/app` 只读，临时文件在 `/tmp`。账号、协作、任务与工作区都保存在同一个 PostgreSQL 库。仅运行一个应用实例和一个调度者。

```sh
sudo install -d -m 0700 -o 1000 -g 1000 "$SISPACE_HOME" "$SISPACE_HOME/config"
```

| 宿主机 | 容器内 | 用途 |
| --- | --- | --- |
| `$SISPACE_HOME/config` | `/run/sispace` | 仅初始化任务可写。应用只读，文件属主 UID 1000，权限 0600 |
| `$SISPACE_HOME/postgres` | 仅数据库维护任务按需挂载 | 使用配套库时单独生成并托管，不交给应用 |
| PostgreSQL 专用数据库 | 远程 TLS 或本机专用 socket | 身份、登录会话、工作区、排程、复核和查重。配套库数据保存在独立命名卷 |

## 3. 选择一种数据库

### A. 接入现有 PostgreSQL

先按[数据库说明](../postgres/README.md)使用专用空库和独立迁移账号完成初始化。以下命令可在隔离维护机执行。用可信密钥系统将迁移 URL 通过标准输入注入，不把迁移口令写入镜像或主服务。此处示例 URL 文件以单行保存，应用角色为 `sispace_app`。数据库和迁移账号须已由管理员配置。

```sh
dc() { docker compose -f compose.yaml "$@"; }
dc run --rm -T --no-deps setup < /dev/null
docker run --rm -i --read-only --cap-drop=ALL --security-opt=no-new-privileges:true \
  "sispace-next:$SISPACE_TAG" node --input-type=module -e '
  import { readFileSync } from "node:fs"
  import { migrate } from "./postgres/migrate.ts"
  try { await migrate(readFileSync(0,"utf8").trim(),"sispace_app") }
  catch { console.error("迁移失败，请核对空库、角色和 TLS。"); process.exitCode=1 }
  ' < "$MIGRATION_URL_FILE"
```

应用配置填写低权限角色的连接串，如 `postgresql://sispace_app:ENCODED_PASSWORD@db.example.org/sispace?sslmode=verify-full`。外部数据库必须具备容器可达的主机名和匹配的信任链。私有 CA 按目标环境只读挂载并配置信任，禁止关闭 TLS 验证。`localhost` 表示容器自身。

### B. 使用配套 PostgreSQL

准备空目录，以下命令仅限首次部署。密钥文件与数据卷分别持久化。请用能够读取 `app.url` 的 UID 1000 账号执行重定向。不要在终端打印文件内容。每次维护使用相同项目名与两份配置，避免误用新的空卷。

```sh
dc() { docker compose -f compose.yaml -f compose.postgres.yaml "$@"; }
sudo install -d -m 0700 -o 1000 -g 1000 "$SISPACE_HOME/postgres"
dc run --rm --no-deps pg-keys
dc up -d --wait postgres
dc run --rm pg-init
dc run --rm pg-check
dc run --rm --no-deps -T setup < "$SISPACE_HOME/postgres/app.url"
```

此方式不发布数据库端口。应用经共享 Unix socket 访问，使用自己的 SCRAM 凭据。数据库、密钥和恢复步骤见[配套库手册](postgres.md)。原实例丢失密钥或挂载时请停止接入并从配套备份恢复。

### 已有部署的知识换版升级

首次企业部署进入第 4 节。内网 HTTP 部署请见第 6 节。以下升级仅适用于已同时具备 `sispace` 和 `sispace_state` 的 Next 专用库。旧分库请原样保留并隔离，不得手工补标识或用初始化命令覆盖。

已有 PostgreSQL 的实例升级时，普通应用账号不能自行添加字段。已有图谱索引也要升级工作区标记。旧程序无法识别带范围的同名制度。已标记的统一库可直接升级，勿在生产库试跑。先用隔离副本验证升级时间和剩余磁盘空间。请先确认项目名、卷名、镜像标签和 `SISPACE_HOME` 与计划一致。若使用不同目录构建，部署时仍要显式沿用原 `COMPOSE_PROJECT_NAME`。不要在不同目录按默认名称拉起第二个实例。

1. 在独立目录构建和验收新提交。保留旧版镜像、Compose 文件和配置。关闭入口、暂停排程，使用原部署配置执行 `dc stop app`（内网入口用 `lan stop lan`），核实没有其他写进程。按[恢复说明](../docs/recovery.md)备份整个 PostgreSQL 数据库并验证，配置及密钥独立托管。
2. 切换为已验证的新镜像标签及匹配的部署文件。沿用第 3 节所选的 `dc` 函数。若使用配套 PostgreSQL，依次运行 `dc run --rm pg-upgrade` 和 `dc run --rm pg-check`。已有库禁止再次执行 `pg-init`、`pg-keys` 或 `setup`。
3. 若使用外部 PostgreSQL，跳过配套库命令。在能访问数据库并已配置证书信任的维护机上，通过专用迁移账号执行下方升级，保持连接凭据仅对该进程可见。迁移有误时停止，不开放入口。

```sh
docker run --rm -i --read-only --cap-drop=ALL --security-opt=no-new-privileges:true \
  "sispace-next:$SISPACE_TAG" node --input-type=module -e '
  import { readFileSync } from "node:fs"
  import { upgrade } from "./postgres/migrate.ts"
  try { await upgrade(readFileSync(0,"utf8").trim()) }
  catch { console.error("升级失败，请核对库标识、所有者、锁和 TLS。"); process.exitCode=1 }
  ' < "$MIGRATION_URL_FILE"
```

4. 按本手册重新预检、启动和检查就绪状态。迁移检查两套 schema。工作区 `/ 5` 升到 `/ 6` 后核对私聊轮次结构和原发布资料。`/ 1` 至 `/ 4` 升到 `/ 6` 后，旧料转待核，旧正式索引清空，依赖它的历史回答隐藏。逐份重新核对并发布后，验证 [新旧称与跨日期查询](../knowledge/ontology.md#同名改名和生效规则)，再测试上一版标注只能作为草稿恢复。旧镜像会拒绝已升级的工作区。内网部署使用 `lan` 命令和 `/readyz` 验证。原计划不自动切换为新日历。抽查已有资料与权限，用只在标注中出现的别名核对跨文档引用，用[两地同名制度](../knowledge/ontology.md#两地都叫差旅办法时怎么查)检查选择前不生成、选择后只引用对应范围的原文。核对旧页面冲突、历史隐藏和定时咨询的适用范围后，再逐项恢复任务和流量。回退时停服并成套还原，不能混跑新旧应用。

## 4. 配置企业身份、模型与首位账号

1. 安全编辑 `config/enterprise.json`，填写站点源、OIDC 签发者、客户端 ID 与密钥、应用连接串。配套库地址已由初始化任务填写。站点源形如 `https://portal.example.org`，使用标准 443 端口。在身份系统登记同一站点的 `/auth/callback`。确保域名、证书和 DNS 均可用。示例域名必须替换。
2. 编辑 `config/models.json`，按[模型目录格式](../gateway/README.md)配置组织、真实模型名、HTTPS 协议及地址。API 密钥放入 `config/model.key`。目录内文件引用一律使用容器路径。核实文件为运行账号所有、权限 0600，目录 0700。不要把配置提交到 Git 或写进环境文件。
3. 通过可信渠道核准首位成员的 OIDC `sub`。以标准输入传入一行，另指定与配置完全相同的签发者。示例组织为 `north`。请按业务需要分别授予管理权限。此后用同一方式增加成员。身份平台停用时必须同步执行本地 `sso-disable` 并核查在途工作、服务账号与计划。

```sh
dc run --rm --no-deps -T app \
  node identity/admin.ts sso-create north owner "试点负责人" < "$VERIFIED_SUBJECT_FILE"
dc run --rm --no-deps -T app \
  node identity/admin.ts sso-models-grant north owner
dc run --rm --no-deps -T app \
  node identity/admin.ts sso-workflows-grant north owner
dc run --rm --no-deps -T app node deployment/enterprise.ts check
```

`check` 验证文件、权限、模型路由、PostgreSQL 账号及工作台。启动验证工作区 schema 和应用角色。默认不启用渠道与开放接口。可选监听器只在容器回环内可用，须另外评审同网络命名空间的受信客户端和[中继](../channels/README.md)或[接入](../integrations/README.md)授权，不要将它们直接映射到网络。

## 5. 启动、验收和回退

```sh
dc up -d --no-build --wait app
dc ps
curl --fail -H 'Host: portal.example.org' http://127.0.0.1:4317/healthz
curl --fail -H 'Host: portal.example.org' http://127.0.0.1:4317/readyz
```

使用真实域名替换示例 Host。应用容器内监听 4317，默认只映射宿主机回环地址。请将[代理模板](nginx.conf)配置在同机 HTTPS 代理，更新域名证书后先 `nginx -t`。若代理本身也是容器，其回环地址不等于宿主机，需使用受控的共享网络并调整上游，不能对公网开放应用端口。禁止给非受信容器加入应用网络。

首轮使用隔离账号验证登录、跨组织隔离、模型出站、资料撤回、取消、重复提交、异常重试、任务启停和重启数据保留。核对[业务清单](../docs/delivery.md)，另行完成浏览器、真实渠道、容量、镜像漏洞与恢复演练。探针成功不代表这些项目已验收。

升级时先在独立目录按新提交制备镜像，记录新旧标签。关入口、暂停排程并执行 `dc stop app`，核实已停服。按[恢复说明](../docs/recovery.md)备份 PostgreSQL 整库，密钥配置独立托管。按所选数据库方案迁移，再用新标签执行预检、启动和复测。失败时停服，恢复配套数据、配置与旧版 Compose 文件，指定旧 `SISPACE_TAG` 后用 `dc up -d --no-build --wait app` 恢复。请勿使用 `down -v` 删除持久数据卷，也不要把镜像回退当作数据库还原。

## 6. 正式内网 HTTP 部署

`lan` 服务绑定宿主机的指定私有 IPv4 和端口，默认端口为 58828。HTTP 会明文传输口令、会话和正文。部署前由网络管理员将端口限制在获准的内网范围，并从允许和拒绝的网段分别验证。部署方依据组织的数据传输要求确认该入口承载的资料范围。

正式部署选择 `lan` 或 `app` 中的一个入口，不能同时启动两套调度进程。内网入口也可以与 PostgreSQL 共用一个 Compose 项目。应用和数据库分容器运行，数据库不向宿主机开放端口。保留原项目名与原目录，以下建库步骤仅限首次安装。`10.23.45.67` 是虚构示例，请替换为宿主机获准使用的私有 IPv4 地址。已有实例请按第 3 节升级。

```sh
export SISPACE_TAG="$(git rev-parse --short=12 HEAD)"
export SISPACE_LAN_HOST=10.23.45.67
export SISPACE_LAN_PORT=58828
export SISPACE_LAN_HOME=/srv/sispace-next-lan
sudo install -d -m 0700 -o 1000 -g 1000 "$SISPACE_LAN_HOME" "$SISPACE_LAN_HOME/config"
export SISPACE_HOME="$SISPACE_LAN_HOME"
export COMPOSE_PROJECT_NAME=sispace-next-lan
dc() { docker compose -f compose.yaml -f compose.postgres.yaml "$@"; }
lan() { dc --profile lan "$@"; }
sudo install -d -m 0700 -o 1000 -g 1000 "$SISPACE_HOME/postgres"
dc run --rm --no-deps pg-keys
dc up -d --wait postgres
dc run --rm pg-init
dc run --rm pg-check
sudo install -m 0600 -o 1000 -g 1000 "$SISPACE_HOME/postgres/app.url" "$SISPACE_LAN_HOME/config/database.url"
```

如使用外部 PostgreSQL，按第 3 节 A 完成专用库迁移，跳过上方从 `dc()` 开始的配套库步骤，使用 `lan() { docker compose -f compose.yaml --profile lan "$@"; }`。将受控低权限连接文件安装到 `config/database.url`，属主 UID 1000、权限 0600，要求校验证书的 TLS。两种方式都按下列步骤继续。已有账号无需重复创建。

```sh
lan run --rm --no-deps lan node identity/admin.ts create team owner '团队负责人'
lan up -d --no-build --wait lan
curl --fail "http://$SISPACE_LAN_HOST:$SISPACE_LAN_PORT/readyz"
```

逐人创建账号，通过私密渠道分发生成的随机口令。轮换和停用分别运行 `identity/admin.ts rotate`、`identity/admin.ts disable`。配置了 `config/models.json` 时，模型密钥使用 `/run/sispace-lan` 下的绝对路径，远程推理仍走受管 HTTPS。缺少目录时提供本地资料摘录。需要模型或流程管理权限的账号分别通过 CLI 授权。

用户使用指定 IP 和端口登录。请求 Host 或 Origin 不符会被拒绝，错误密码按既有团队规则限流。中断后登录同一实例可继续已保存的工作区。停服用 `lan stop lan`，升级及回退以同一 PostgreSQL 的整库快照、配置和镜像标签为单位。

## Q3 临时体验启动与停服测试

2026-12-13 00:24（北京时间），Q3 执行人（GPT-6.3 Astra，medium）认领，基线 `main e98a337`。联合树 `d2a1bf5` 在 Linux amd64 模拟分组复验中，两次体验合计 56935 ms，第二次停服收到退出码 null。原日志缺少信号及单次时长，原因待证。

计划在 `tests/startup.test.ts` 合成正常停服和 30 秒看门狗先后触发的时序，统一发送首次 TERM，超时必须失败并有界收尾。记录实例、阶段、时长及退出结果，保留真实临时 PG17 重启、清理和全部断言。只用合成输入，输出仅供验收人员定位，禁止打印口令。定向验证后等待协调者安排重型验收。仅改测试和本节，不改产品、权限、依赖或 CI。

**定向复验 · 草稿 #103**　原测试的正常停服、异常清理和看门狗可分别发 TERM，服务只注册一次 TERM 处理。独立合成 Node 子进程以输出确认首个 TERM 已被处理，再发第二个 TERM。两种触发顺序均得到 `code=null signal=SIGTERM`。这证实了可导致同一表现的时序，不能据此认定原联合树的实际信号或超时。

每次启动独立计时，包含会话、请求和停服。首次 TERM 后不再重复发送。满 30 秒即判失败并中断读取和请求，即使迟到的退出码为 0 也失败。仅为回收等待 5 秒，仍未退出则向本次子进程发 KILL，再等最多 2 秒。若 `close=false`，回收未确认，需按该次隔离环境核查残留的临时 PG 和目录，不得据此清理其他实例。失败信息记录实例、阶段、总耗时、首次信号原因与时间、超时阶段与时间、强制回收及退出码和信号，原异常保留为 cause。

macOS、Node 24.24.0、PG 17.10，锁定依赖安装、构建和类型检查通过。`node --test tests/startup.test.ts` 9/9，含虚拟时间下两种先后顺序和无响应回收、未超时的信号退出，以及原 5 例。真实临时 PG 两次启动与目录清理合计 2302 ms，团队演示 1218 ms。未重现 Linux 模拟负载，未跑 Docker、全量或集成，等待负责人串行安排。回退只需还原本卡测试和文档，无数据迁移。
