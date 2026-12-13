# 宿主机部署与回退演练

默认交付路径为 [Docker Compose](docker.md)。本页用于直接在宿主机上运行或排查。

适用 Linux x86_64、Node.js 24.24.0、systemd、同机 Nginx 和独立 PostgreSQL。模板面向受控试验，需在目标环境完成验收。浏览器仅访问 HTTPS 的 `portal.example.org`。替换该占位域名、证书路径和所有示例值。

## 从仓库到可运行版本

推荐按照[项目首页](../README.md)从 GitHub 拉取审核通过的提交。首次部署前用 `git checkout --detach <完整提交号>` 固定源版本，核对 `git rev-parse HEAD`。在 Linux x64 glibc 上以非 root 发布账号执行 `node deployment/prepare.ts "$BASE" "$LABEL"`，也可用 `npm run release:prepare -- "$BASE" "$LABEL"`。首次需要访问 npm，已备齐缓存时可设置 `npm_config_offline=true`。使用机器上独立的构建账号和受信的依赖源。

1. 推荐把 `BASE` 设为 `/opt/sispace-next`，使用下节的目录权限。若先在构建机制作，再按原权限复制到目标机的新标签目录，保留版本文件，禁止与旧目录合并。目标主机需要 Node.js 24.24.0。服务端不会自动安装系统软件或创建业务数据库。
2. 制备过程只从干净的 Git 提交取文件。进入新临时目录先验证来源，再安装依赖、检查类型、构建前端并联调。仅在本机使用合成身份、模型和临时 PostgreSQL。`initdb`、`pg_ctl`、`postgres` 需在 PATH 或 `SISPACE_PG_BIN` 下。构建机需安装 Git、OpenSSL、Node.js 和 npm。禁止在构建机配置生产凭据。
3. 成功时记录最后一行 JSON。`sourceDigest` 是源码清单摘要，`sha256` 是版本目录摘要。下载压缩包时先核验另附的压缩文件 SHA-256，再以 `umask 022` 解压到可信的新目录。两种摘要不可互换。制品中的目录为 0755，文件为 0644 或 0755。
4. 装有 PostgreSQL 17 工具的普通账号在版本目录执行 `node server.ts --demo` 可离线查看，按 Ctrl+C 退出。`node scripts/check-postgres.ts --installed` 可重复运行已安装版本的合成验收。请不要在版本目录新建数据、日志或配置。构建失败时保留原服务，检查日志后换用新标签重试。工具只清理自己的临时构建目录。
5. 使用此命令完成制备后，可跳过下节的手工安装与 `stage`。仅在核实停服、身份配置、数据恢复点和目标版本后执行 `activate`。离线包不含 Git、Node.js、PostgreSQL、TLS 证书、真实配置与账号。

## 手工制备与版本切换

1. 运维准备无登录权限的独立 `sispace` 用户与组，和单独的发布账号。`/opt/sispace-next` 由发布账号维护，服务账号仅可读取和进入；禁止组或其他人写入。Node 放在 `/opt/node-v24.24.0-linux-x64/bin`。受审源目录与部署目录分开。不要使用 root 运行应用。
2. 在干净构建树执行 `npm run check:source`、`npm ci --ignore-scripts`、`npm run dsh:install`、`npm run check:integration`、`npm run build`。核查通过后使用发布账号执行下列命令。部署标签只允许字母、数字、短横线和下划线。
3. 在受保护的独立记录中保存每个标签对应的源码提交、制品摘要、实际依赖通知、配置标识和恢复点。核对摘要的可信来源，脚本本身不提供制品签名。

```sh
BASE=/opt/sispace-next
node deployment/release.ts stage "$BASE" "$LABEL"
# 保存上一步输出的 sha256 到 DIGEST。完成停服和备份后再运行下一行。
node deployment/release.ts activate "$BASE" "$LABEL" "$DIGEST" --stopped
```

`stage` 要求已有独立父目录和全新版本标签，检查源码清单、锁文件及官方运行器，复制源码、前端与已安装运行包，输出 SHA-256。`activate` 仅在停服后执行，复核制品内容并原子切换 `current` 相对链接，不删除旧制品。停服参数是人工确认，无法自动识别所有实例。不要将配置或运行数据放进制品。

## 启动前检查

- 按[数据库说明](../postgres/README.md)创建业务库和低权限应用账号。生产远端连接要求 `sslmode=verify-full`，预先配置信任链。OIDC 注册回调地址 `https://portal.example.org/auth/callback`，按[账号说明](../identity/OIDC.md)使用与服务一致的签发者和 PostgreSQL 应用连接预登记成员。
- `/etc/sispace-next/enterprise.json` 是由 systemd 读取的根用户私有文件，权限 0600，通过 `LoadCredential` 提供给进程。JSON 对象仅接受字符串字段。必填 `SISPACE_PUBLIC_ORIGIN`、`SISPACE_OIDC_ISSUER`、`SISPACE_OIDC_CLIENT_ID`、`SISPACE_OIDC_CLIENT_SECRET`、`SISPACE_DATABASE_URL`、`SISPACE_MODEL_CATALOG_FILE`。请勿把值写进 Unit、命令行或仓库。端口固定 4317。
- [模型目录](../gateway/README.md)及 API 密钥均使用部署树之外的绝对路径，文件属主 `sispace` 且权限 0600。可选 `SISPACE_RELAY_FILE` 与成对的 `SISPACE_INTEGRATIONS_FILE`、`SISPACE_INTEGRATIONS_PORT` 仅用于获准内网接入，端口彼此独立，不通过此代理公开。完整配置及绑定在实际启动时检查。按目标机策略限制出站。此单元不提供 DSH 与主服务之间的强隔离，敏感生产场景仍需单独验收运行器权限。
- 服务单元检查用户、版本、配置来源、密钥权限、模型路由、前端文件与 PostgreSQL 预登记账号，随后启动企业服务。模型与身份提供方连通性另验。单元及代理参考 [systemd.exec](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html) 和 [NGINX proxy](https://nginx.org/en/docs/http/ngx_http_proxy_module.html)。

### 企业配置示意

以下仅展示字段。由受信配置系统在仓库外生成 `enterprise.json`，占位内容须替换。应用账号无建库、迁移和绕过行级安全的权限。身份、任务、复核、协作和业务数据由同一个 PostgreSQL 数据库持久化。只运行一个应用实例。

```json
{
  "SISPACE_PUBLIC_ORIGIN": "https://portal.example.org",
  "SISPACE_OIDC_ISSUER": "https://login.example.org",
  "SISPACE_OIDC_CLIENT_ID": "replace-with-client-id",
  "SISPACE_OIDC_CLIENT_SECRET": "replace-through-secret-store",
  "SISPACE_DATABASE_URL": "postgresql://sispace_app:replace@db.example.org/sispace?sslmode=verify-full",
  "SISPACE_MODEL_CATALOG_FILE": "/etc/sispace-next/models.json"
}
```

维护窗口内，先按[空库步骤](../postgres/README.md)由独立迁移账号初始化数据库。再以 `sispace` 账号设置工作目录和签发者，使用受信的 `sub` 文件预登记首位成员。模型管理和流程管理分别授权，示例组织须与模型目录一致。后续成员逐人登记。服务启动前核对 PostgreSQL 状态 schema 和预登记的有效成员。具体实例须与部署记录对照。

```sh
export CREDENTIALS_DIRECTORY=/维护进程可读的受保护配置目录
export SISPACE_OIDC_ISSUER=https://login.example.org
node identity/admin.ts sso-create north owner "试点负责人" < "$VERIFIED_SUBJECT_FILE"
node identity/admin.ts sso-models-grant north owner
node identity/admin.ts sso-workflows-grant north owner
```

离岗或撤权时同步执行本地 `sso-disable`，核查排程、服务账号和未结事项。可选的[渠道中继](../channels/README.md)与[开放接口](../integrations/README.md)复用 PostgreSQL 迁移时创建的查重表。发生数据库状态缺失时应先隔离并核对恢复点。企业包装入口仅从 systemd 的凭据目录读取配置，拒绝额外注入 `SISPACE_*` 变量。预登记命令应在独立维护进程运行。

## 上线前演练

由运维将 `sispace-next.service` 放入系统单元目录，将 `nginx.conf` 作为 Nginx 的 http 级 include。使用独立的默认虚拟主机拒绝其他域名和明文请求。入口关闭访问日志及应用请求的代理重试，保留规范公网 Host，禁用响应缓冲以支持流式会话。日志采集另行脱敏，禁止采集回调参数及请求头。先验证配置，在隔离网络中启动服务，探针通过后再验证代理和真实授权链。

```sh
systemd-analyze verify /etc/systemd/system/sispace-next.service
nginx -t
systemctl daemon-reload
systemctl start sispace-next.service
curl --fail -H 'Host: portal.example.org' http://127.0.0.1:4317/healthz
curl --fail -H 'Host: portal.example.org' http://127.0.0.1:4317/readyz
```

`/healthz` 检查进程，`/readyz` 还检查工作区、身份目录与调度状态。需额外验证 SSO、跨组织权限、撤权、流式取消、费用与渠道回执。未获准不得接入生产。

## 回退

先关闭入口与作业、停止全部应用进程，按[停服恢复说明](../docs/recovery.md)备份、验证和恢复。使用独立留存的上一版标签和摘要执行 `node deployment/release.ts activate "$BASE" "$OLD_LABEL" "$OLD_DIGEST" --stopped`。成套恢复匹配的数据库与配置，核查恢复点后的权限变化及未决动作。重测健康、就绪、登录、授权和数据范围后再放量。禁止两个版本共写，切换链接不能回滚数据库状态或外部动作。
