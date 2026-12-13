<p align="center"><img src="web/public/brand.svg" width="64" alt=""></p>
<h1 align="center">SiSpace Next · 硅基空间</h1>

<p align="center">
  <strong>企业级数字员工平台</strong><br>
  统一创建、管理和运营数字员工，让 AI Agent 在企业内部承接具体工作。<br><br>
  <strong>An open-source enterprise platform for digital employees</strong><br>
  Give AI agents defined roles, company knowledge, procedures and permissions to take on real work.
</p>

<p align="center">
  <a href="#中文介绍">中文介绍</a> · <a href="#english">English</a> ·
  <a href="#screenshots">产品截图 · Screenshots</a> ·
  <strong><a href="#quick-start">快速体验 · Quick start</a></strong> ·
  <a href="deployment/docker.md">部署 · Deployment</a> · <a href="LICENSE">MIT</a>
</p>

## 中文介绍

**硅基空间（SiSpace Next）是一个开源、可私有化部署的企业级数字员工平台。** 它为企业提供统一的数字员工创建与管理入口，将岗位职责、企业知识库、标准作业程序（SOP）、技能工具和权限管理结合起来，让 AI Agent 能够遵循企业的业务规则，在明确的授权范围内承接具体工作。

业务部门最了解一项工作该怎么做。通过硅基空间，他们可以把制度、经验和操作规范沉淀为可复用的岗位能力。企业管理员统一管理身份、权限和模型资源。随着业务变化，团队可以持续更新知识、调整流程、验证结果，让数字员工的工作方式与企业保持同步。

- **创建数字员工，明确岗位职责。** 业务负责人为不同岗位设定角色、职责和工作要求，选择获准使用的模型，按需向同事开放咨询，或组织多位数字员工分工协作。
- **管理知识库，让工作有据可查。** 将企业制度、业务手册和岗位经验整理为可维护的知识，标明适用范围，核对后发布。制度换版或撤回时，依赖旧资料的回答也会受到相应限制。
- **管理 SOP，把经验变成可复用的流程。** 将判断条件、处理步骤和人工复核要求写入 SOP。维护人可以用不同案例试走分支，找出缺失的条件和不符合预期的处理路径。
- **配置业务技能，产出可复核的结果。** 通过技能工具完成材料预检、数据比对和文稿起草。经办人可以核对原始输入、查看差异、修订后再提交复核。
- **统一管理权限与运行。** 企业按组织和角色划分咨询、维护、复核与模型管理权限，管理模型用量和费用。成员可安排定时咨询，按执行编号核对结果。

**以合同续签为例。** HR 可以为员工关系顾问维护续签制度，让经办人查到适用条款。流程负责人配置提前预检天数和复核清单。经办人使用续签预检技能核对到期日期和待补材料，再交由指定同事复核。制度提供依据，SOP 规定步骤，技能完成具体核对，最终决定由有权限的人作出。

> **开源预览版范围**　现有六类内置流程技能，支持内部复核。分支 SOP 可编辑、保存和试走。通用技能按员工挂载仍在[设计阶段](runtime/README.md#s1a-员工只读技能设计)。内部复核通过不会自动签约或改写外部业务系统。

## English

**SiSpace Next is an open-source, self-hosted platform for creating and managing digital employees across an enterprise.** It brings the knowledge, procedures and tools of a job into one place so teams can give AI agents specific responsibilities and decide where human judgment is required.

Business owners define each digital employee’s role, publish approved knowledge and test standard operating procedures (SOPs) against sample cases. Employees can consult a specialist, bring several digital employees together on a task or schedule recurring consultations. Administrators control access by organization and role, manage available models and monitor usage and costs.

Consider a contract renewal. An HR specialist can check the applicable policy with a digital employee, use a built-in skill to compare the expiry date against the renewal window and send a checklist to a designated reviewer. The reviewer can return the draft for corrections and compare revisions before approving it.

The preview includes six built-in workflow skills. Teams can save and simulate branching SOPs. Assigning arbitrary tools to individual agents is still in design. Internal approval does not sign a contract or update an external system.

## Screenshots

以下截图来自使用虚构数据的演示环境，点击可看原图。Select an image to view the full-size demo with synthetic data.

[![管理工作台 · Create digital employees and manage access](https://raw.githubusercontent.com/is-test88/SiSpace-Next/44d17ff164fcfdf97a36355668c2b029133313fd/platform.png)](https://raw.githubusercontent.com/is-test88/SiSpace-Next/44d17ff164fcfdf97a36355668c2b029133313fd/platform.png)

| 知识库与版本 · Knowledge base | 流程技能与复核权限 · Skills and reviewer access |
| --- | --- |
| [![资料版本与发布状态 · Document versions](https://raw.githubusercontent.com/is-test88/SiSpace-Next/44d17ff164fcfdf97a36355668c2b029133313fd/knowledge.png)](https://raw.githubusercontent.com/is-test88/SiSpace-Next/44d17ff164fcfdf97a36355668c2b029133313fd/knowledge.png) | [![选择技能并设置复核清单 · Configure a workflow skill](https://raw.githubusercontent.com/is-test88/SiSpace-Next/44d17ff164fcfdf97a36355668c2b029133313fd/sop.png)](https://raw.githubusercontent.com/is-test88/SiSpace-Next/44d17ff164fcfdf97a36355668c2b029133313fd/sop.png) |
| **分支 SOP 与用例 · SOP editor** | **对话与依据 · Source-backed answers** |
| [![合同续签预检分支与试走 · Simulate a renewal procedure](https://raw.githubusercontent.com/is-test88/SiSpace-Next/44d17ff164fcfdf97a36355668c2b029133313fd/branch.png)](https://raw.githubusercontent.com/is-test88/SiSpace-Next/44d17ff164fcfdf97a36355668c2b029133313fd/branch.png) | [![核对答复引用的原文 · Inspect a source passage](https://raw.githubusercontent.com/is-test88/SiSpace-Next/44d17ff164fcfdf97a36355668c2b029133313fd/sources.png)](https://raw.githubusercontent.com/is-test88/SiSpace-Next/44d17ff164fcfdf97a36355668c2b029133313fd/sources.png) |

## Quick start

**本机快速体验**　内置临时团队，无需注册或模型密钥。演示使用虚构资料，直接展示匹配的原文摘录。界面为中文，建议使用 1280×720 或更大的桌面浏览器窗口。

**Local demo**　Temporary team accounts are included. No API key required. The Chinese desktop UI shows excerpts from sample documents without calling a model. A temporary database starts automatically.

**环境 / Requirements**　macOS or Linux (non-root) · Git · Node.js 24.24.0 · npm · OpenSSL · PostgreSQL 17 (`initdb`, `pg_ctl`, `postgres`). 如果命令不在 `PATH`，将 `SISPACE_PG_BIN` 指向这些工具所在目录。If needed, set `SISPACE_PG_BIN` to the directory containing those tools.

```sh
git clone --depth 1 https://github.com/is-test88/SiSpace-Next.git
cd SiSpace-Next
npm run check:source
npm ci --ignore-scripts
npm run build
node server.ts --demo
```

**[启动后打开团队工作台 · Open the local team demo](http://127.0.0.1:4317)**

终端会显示四个临时账号的随机密码。使用组织 `north`、账号 `owner` 和对应密码登录，进入 **管理工作台**。Use the temporary password printed for `north` / `owner` and open **管理工作台** (Management).

| 体验路径 | What to try |
| --- | --- |
| **我的数字员工 → 创建数字员工**，填写岗位名称和角色指令。 | Create a digital employee and define its responsibilities. |
| **员工知识库**，查看 ER 顾问的资料和发布版本。 | Inspect the documents available to the employee relations specialist. |
| **流程与办理 → 流程设置**，查看技能、复核清单和复核资格。 | Explore the built-in skills, checklists and reviewer permissions. |
| 点击 **示例 · 合同续签预检**，选择用例并逐步试走。 | Open the contract renewal example and step through a test case. |
| 在独立的浏览器配置文件中用 `north` / `lin` 登录，由负责人在 ER 顾问卡片上点 **授权咨询**，观察撤权前后的变化。 | Sign in as `north` / `lin` in a separate browser profile. Revoke access as the owner and check what changes for the user. |

在终端按 **Ctrl+C** 正常退出并清除临时数据。Press **Ctrl+C** in the terminal to stop the demo and remove its temporary database.

[多人权限演练 · Team access](#先体验一次多人协作) · [Docker 体验 · Try Docker](#从-github-拉取并用-docker-构建) · [已有部署升级前必读 · Upgrade notes](#已有部署请先看这里)

## 项目文档

部署首选 Linux 单机 Docker Compose。真实登录、模型质量、企业渠道和线上容量仍需在目标环境验收。

[Docker 部署手册](deployment/docker.md) · [宿主机部署](deployment/README.md) · [备份与恢复](docs/recovery.md) · [技术方案](docs/architecture.md) · [参与贡献](docs/module-assignments.md) · [产品地图与角色走查](docs/product-map.md) · [全项目路线图](docs/roadmap.md) · [工程标准](docs/engineering.md) · [项目原则](AGENTS.md) · [功能边界与验收](docs/delivery.md) · [团队试用](docs/team.md) · [来源](docs/provenance.md) · [独立交付](docs/independence.md)

## 从事项查到依据

在“管理工作台 → 员工知识库”选择资料，手工标注或提取候选。负责人核对原文和适用条件后可在发布前对照试查。点选图谱中的实体查看上下游和来源，用“知识体检”定位可能冲突和缺失关系。咨询时在同一数字员工获准的资料内，按日期、主体等条件寻找完整依据。遇到同名、条件不全、互斥规则冲突时先澄清。

[从两段资料开始](knowledge/ontology.md) · [HR 领域示例](knowledge/ontology.md#领域本体和验收问题) · [同名、改名和生效规则](knowledge/ontology.md#同名改名和生效规则) · [并行开发分工](docs/module-assignments.md)

## 已有部署请先看这里

本次工作区需升级至 `/ 6`。从 `/ 5` 升级只新增私聊拟稿关联，保留已发布资料。从 `/ 1` 到 `/ 4` 升级时，未逐份核对的全部旧资料转待核，旧引用隐藏。负责人先重审，再逐份发布。旧镜像无法直接打开升级后的库。近期变更还包括[本体和知识图谱](knowledge/ontology.md)、[知识换版](knowledge/README.md)、[复核改派与退回重提](workflows/README.md)、[含调休的工作日历](schedules/README.md)。已有统一存储的 Next 数据库需安排停服窗口，先备份整个 PostgreSQL 库（含两个 schema），独立保存密钥与配置，再使用新镜像[升级、核验和启动](deployment/docker.md#已有部署的知识换版升级)。请保留原 Compose 项目名、卷和密钥。首次安装直接按下方流程操作。

## 从 GitHub 拉取并用 Docker 构建

面向 Linux x86_64，使用 Docker Engine、Compose v2 和 Git。构建时需要访问镜像、Debian 软件包及 npm 依赖源，宿主机无需安装 Node.js、PostgreSQL 或模型。克隆公开仓库，核对提交号后执行下方脚本。

```sh
git clone --branch main --single-branch https://github.com/is-test88/SiSpace-Next.git
cd SiSpace-Next
git rev-parse HEAD
sh deployment/docker-check.sh
export SISPACE_TAG="$(git rev-parse --short=12 HEAD)"
docker compose run --rm --no-deps --service-ports demo
```

打开 [http://127.0.0.1:4317](http://127.0.0.1:4317)。终端显示四个临时账号，按 Ctrl+C 退出并销毁演示数据。**线上使用 `app` 服务。不要把演示服务暴露给其他人。** 验证脚本只在本机构建镜像和进行合成检查，不推送镜像或切换线上服务。

企业部署见[Docker 操作手册](deployment/docker.md)。可使用现有 PostgreSQL，或使用[配套独立 PostgreSQL](deployment/postgres.md)。首次部署需要配置 OIDC、受信 HTTPS 入口、模型 API 和预登记账号。应用默认只把端口映射到宿主机回环地址。正式模式统一使用一个专用 PostgreSQL 库。只运行一个应用实例。

无企业登录配置的正式团队可在获准内网启用[口令团队 HTTP 部署](deployment/docker.md#6-正式内网-http-部署)。账号、登录会话、工作区和操作状态都写入指定的正式 PostgreSQL 库。

## 不使用 Docker 时从源码制备

部署时以已核对的完整提交号为准。以下命令在 Linux x64 glibc 构建机上执行，使用普通账号，需 Node.js 24.24.0、npm、Git、OpenSSL 及 PostgreSQL 17 服务端命令。只会启动临时数据库，不需要提供业务连接串、模型密钥或企业凭据。

```sh
git rev-parse HEAD
# 若 PostgreSQL 不在 PATH，指向包含 initdb、pg_ctl 和 postgres 的目录
# export SISPACE_PG_BIN=/usr/lib/postgresql/17/bin
BASE="$(cd .. && pwd)/sispace-releases"
mkdir -p -m 755 "$BASE"
LABEL="next-$(git rev-parse --short=12 HEAD)"
node deployment/prepare.ts "$BASE" "$LABEL"
```

构建会在独立目录中验证提交、按两份锁文件安装依赖、运行类型和集成检查、生成带工作台的运行目录，并从制品再次执行验收。**只有命令成功退出并打印包含 `commit`、`label` 和 `sha256` 的最终 JSON 时才可使用该版本。** 它不会切换线上版本或启动常驻服务。已有同名目录会被保护。切换、停服、回退和企业配置见[单机部署](deployment/README.md)。

单用户和临时团队也需要 PostgreSQL 17 命令行工具。已经取得部署包时进入解压出的版本目录运行 `node server.ts --demo`，无需安装依赖或构建。不要在制品中运行 `npm ci`、`npm start` 或 `npm run team:demo`，这些命令用于源码目录。

## 能完成哪些工作

| 入口 | 操作与边界 |
| --- | --- |
| 对话、资料与备忘 | 私聊流式回答、停止、核对结果、跨过北京时间零点后可选原日期或今天编辑，确认后再发送。可展开来源。附件先预览，选段加入问题。个人备忘只在本人主动选取后加入草稿，最近操作保留最多 100 条简要记录 |
| [数字员工与知识](knowledge/README.md) | 配置员工、授权咨询、分段导入与整份撤回。撤回后隐藏依赖回答 |
| [广场与协作](collaboration/README.md) | 组织内发布、申请、审批，为 2 至 4 位员工分工。每位员工独立回答，汇总只给发起人 |
| [流程与办理](workflows/README.md) | 续签预检、协议草稿、考勤核对、组织调整、用车核对与自定义事项。版本固定，双人复核，通过后下载内部草稿 |
| [定时任务](schedules/README.md) | 北京时间预览、试跑、启停与异常核对。结果进入本人私聊，不执行外部业务操作 |
| [模型管理](gateway/README.md) · [企业身份](identity/OIDC.md) | 按组织启停与选模、核对用量、账号预登记与撤权。身份提供方单侧停用须同步到本地目录 |
| [私聊中继](channels/README.md) · [开放接口](integrations/README.md) | 企业模式按需启用签名中继、本机 HTTP、CLI 和受限 MCP 工具。默认关闭，须另接具体渠道 |

## 先体验一次多人协作

从 GitHub 克隆项目或解压源码后，在含 `package.json` 的项目根目录执行。使用 macOS 或 Linux 普通账号、Node.js 24.24.0 和 PostgreSQL 17。如果工具不在 PATH，请将 `SISPACE_PG_BIN` 指向包含 initdb、pg_ctl 和 postgres 的目录。首次运行或锁文件变化后安装依赖。演示启动时会构建工作台，由进程启动独立的临时 PostgreSQL，无需预建数据库、企业账号或模型密钥。

```sh
npm run check:source
npm ci --ignore-scripts
npm run team:demo
```

打开 [http://127.0.0.1:4317](http://127.0.0.1:4317)。启动时会在当前终端显示 4 个随机密码，演示进程停止即失效，临时数据库在正常退出时清理。请使用不同浏览器配置文件或普通窗口与隐私窗口分开登录，同一个浏览器配置下的多个标签页共享登录身份。

| 组织 | 账号 | 试用动作 |
| --- | --- | --- |
| `north` | `owner` | 进入管理工作台，在 ER 顾问卡片点击“授权咨询”，可授予和撤回同事的咨询权限 |
| `north` | `lin` | 向 ER 顾问提问并展开来源。登录时已获授权 |
| `north` | `zhou` | 使用同一位顾问提问，检查最近会话中没有林同事的问题 |
| `south` | `lin` | 验证同名账号在另一个组织看不到北区的顾问和记录 |

建议先让 `north/lin` 提问。再由 `north/owner` 撤回其权限，观察林同事的工作台。重新授权后可以重新咨询，之前的私聊不会重新出现。服务端在每次请求时核验，页面每 5 秒及回到前台时检查权限变化。演示不会连接外部模型或业务系统。

## 运行方式

| 命令 | 用途 |
| --- | --- |
| `npm run team:demo` | 临时团队与预置授权，关闭即清空 |
| `npm start` | 单用户体验，预置两个员工与示例知识，每次启动使用新建的 PostgreSQL 临时库 |
| `npm run team` | 持久团队，初始没有账号和员工，先按[团队说明](docs/team.md)创建账号。须设置 `SISPACE_DATABASE_URL` 指向已迁移的专用 PostgreSQL |
| `npm ci --ignore-scripts` | 按主锁文件安装工作台、身份、数据库驱动与开发工具，独立 DSH 目录不随之安装 |
| `npm run check:source` | 离线核验交付文件和依赖来源，无需安装第三方包。生成独立源码和审查清单见[说明](docs/independence.md) |
| `npm run check` | 严格 TypeScript 检查和自动化测试，含 Vite 构建、企业身份协议与运行器锁文件检查。需 Git、OpenSSL 和 PostgreSQL 17。官方 SDK 合成联调用 `npm run check:integration` |
| `npm run check:postgres` | 以本机 PostgreSQL 工具新建临时集群，运行默认测试，支持指定用例。详见[数据库说明](postgres/README.md) |

直接从源码启动时默认监听本机回环地址。企业和演示容器默认映射到宿主机回环地址。局域网口令团队由管理员单独启用，可绑定指定私有 IPv4 并在获准内网提供正式 HTTP 服务。OIDC 企业入口由同机 HTTPS 代理提供，两种正式入口均使用 PostgreSQL。

### 维护员工、资料和模型

- 在“我的数字员工”配置角色指令、开场白、最多四个快捷问题及组织可用的模型。开场白和快捷问题共享给受邀成员。点击问题只会填入输入框。
- 在“员工知识库”选择[导入文档](knowledge/README.md)，预览 DOCX、TXT、Markdown 或 CSV 的文字与分段后保存草稿。整份核对并发布后才生效，撤回也以整份为单位。
- [模型管理](gateway/README.md#组织模型管理)向获授权的组织管理员开放，支持启停、默认模型、付费风险提示、连接测试、调用与费用统计。新增供应商、密钥和组织授权范围由部署管理员在服务端配置。
- 首次运行请使用专用空目录和空库。无用途标识的历史库（含早期试验版）会被拒绝，请原样留存。已标记的 Next PostgreSQL 工作区在升级前备份并按[数据库说明](postgres/README.md)执行 `node postgres/migrate.ts --upgrade`。团队模式切换远程 API 或资料摘录后需要重新登录。

### 企业验证和运行器升级

- [模型连接与测试](gateway/README.md)支持 Messages 和 Chat Completions 两种流式 HTTPS API。管理员配置组织可用范围和密钥，负责人在数字员工卡片选择模型。调整实际路由后需新建会话。`npm run model:probe` 会发起一次合成请求，可能产生用量。

- [企业登录](identity/OIDC.md)需要专用回调地址、预登记的成员、完成迁移的 PostgreSQL 和本机 HTTPS 反向代理。构建完成后用 `npm run enterprise` 启动。
- [DSH 选型与更新](docs/dsh-upgrades.md)说明当前选定的官方预发布版本、整套升级和恢复流程。`npm run dsh:updates` 只查询公开 npm 包，不改锁文件。
- 安装主依赖和本机 PostgreSQL 工具后，执行 `npm run dsh:install` 和 `npm run check:integration`。该测试启动专用临时数据库、独立企业进程、合成身份服务、真实 DSH SDK 和本机合成模型。无需提供外部账号或密钥。

### 单用户五分钟体验

如只想体验个人对话和知识维护，请先停止团队演示，在已完成构建的项目目录运行 `node server.ts`，再打开[本机工作台](http://127.0.0.1:4317)，无需登录。

1. 选择 **ER 顾问**，点“回复草稿”后按 Enter。展开参考来源，对照原文。可复制或下载为文本，系统不会发给主管。
2. 切换到 **IT 服务助手**，询问“会议室投屏连接失败，怎么排查？”。通过左侧搜索找回前一条会话。
3. 打开 **管理工作台 → 我的数字员工 → 创建数字员工**，创建“会务助手”，角色指令填“根据会务资料回答参会问题”。
4. 在新员工的 **知识库 → 添加知识** 中新增“会务签到”，正文填“签到地点为云杉厅”，保存草稿。点“核对与发布”，选普通资料，试查“会务签到在哪里？”，确认原文和范围后发布。点“发起对话”，问“会务签到在哪里？”，核对引用。图谱优先，普通原文可按关键词和业务近义词检索，角色说明只在受管推理模式参与回答。
5. 返回管理台，撤回刚添加的资料。重新打开原会话，确认引用它的回答已隐藏。单用户演示重启后会创建新的临时库，刚添加的资料不会保留。

| 配置 | 默认值及用途 |
| --- | --- |
| `SISPACE_PORT` | `4317`，修改后按对应端口打开回环地址 |
| `SISPACE_DATABASE_URL` | 正式团队与企业模式的专用 PostgreSQL 应用连接。Docker 内网入口从只读凭据文件加载。 |
| `SISPACE_MODEL_CATALOG_FILE` | [多模型目录](gateway/README.md)的绝对路径。按组织授权，企业模式须配置目录或单一 API |
| `SISPACE_MESSAGES_URL` 或 `SISPACE_CHAT_COMPLETIONS_URL` | [单一 API](gateway/README.md)须同时配置 `SISPACE_MODEL`、`SISPACE_MODEL_KEY_FILE`。所有组织可用。不得与目录混用 |

## 代码导航

| 目录 | 可以从哪里读起 |
| --- | --- |
| [Web](web/app.tsx) | 对话和管理工作台的切换，列表、输入、引用与撤回 |
| [本机服务](server.ts) · [接口](http.ts) | 启动、静态文件白名单、会话、跨站请求校验与接口映射 |
| [契约](contracts.ts) · [平台](postgres/index.ts) | 员工、知识、会话授权和请求去重。重点看 [轮次提交](postgres/turns.ts) 与 [撤回策略](postgres/schema.sql) |
| [回答端口](runtime/README.md) | 本地摘录、DSH 进程协议、增量回调、可选官方 SDK 文本进程和[模型连接](gateway/README.md) |
| [私聊](channels/README.md) · [业务动作](business/README.md) | 签名私聊中继、动作确认、唯一认领和回执不明处理。通用动作模块尚未连接外部业务系统 |
| [测试](tests) | `npm test` 构建前端并执行默认用例。可单独运行 `node --test tests/startup.test.ts` 验证临时库的首次启动、重启与清理 |
| [团队身份](identity/index.ts) · [账号工具](identity/admin.ts) | 本机及企业目录、密码轮换、企业身份绑定、停用和会话过期 |
| [PostgreSQL](postgres/README.md) | 独立数据库角色、事务内身份、行级安全策略、并发与授权 |

## 验证范围

开发阶段曾在 Node.js 24.24.0、PostgreSQL 17.12 验证严格类型检查、HTTP、真实 PostgreSQL、React DOM 与 jsdom、合成 HTTPS 身份服务、官方 DSH 子进程与合成模型、模拟渠道。Node 启动时可能提示类型擦除 API 仍处于实验阶段。Chrome 的 1280×720 和 1600×900 窗口已纳入 CI。尚未完成目标终端全面验收、企业身份提供方对接、真实模型与企业自建消息平台联调、多机压力测试及业务接管。

## 参与贡献

欢迎用合成数据提交可复现的 issue 或测试。请附版本、操作步骤和期望结果，避免提交真实资料。文档中早期任务和评审编号来自发布前开发记录，公开版本从本快照开始。详见[交接说明](docs/handoff.md)。

## 许可

本项目自研实现采用 [MIT](LICENSE)。外部运行时、DSH 和第三方组件保留各自条款。源码仓库提交依赖声明与锁文件。制品由构建机按锁安装，包含生产依赖和工作台通知，不包含模型权重或企业凭据。
