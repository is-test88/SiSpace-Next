# 开发来源与交付范围

## 来源边界

初版在私有开发分支上以空文件树起步，该分支有历史父提交。项目方已删除原仓库的重构分支。此前的起点、对照版本与评审记录需按实际存档核实。独立交付使用[获审快照](independence.md)，不将祖先对象、标签、业务数据或旧构建物加入项目。转换交付形式不改变此前作品的许可或来源。

产品需求取自产品负责人的指示、现有功能和界面行为、可以核对的业务场景与公开标准。早期调查接触过旧仓库，业务边界由评审方提炼。新实现单独编写，使用合成样本，不承诺完成了经第三方鉴证的洁净室开发。

| 对象 | 本次来源和处理 | 交付前复核 |
| --- | --- | --- |
| E2B `identity/reconciliation.ts`、`tests/identity-reconciliation.test.ts` | 依据本项目 E2A 时间线与负责人派工独立编写 MIT 离线复算、虚构短号样例和反例，无新增依赖 | 复核仅合成数据、无运行入口接入及外部写入 |
| 平台、会话、渠道、业务动作、网页、测试、示例与项目说明 | 本分支独立编写，采用 MIT，未引入旧实现作为运行依赖 | 核对作者和权利主体、贡献授权、相似片段及可分离的第三方内容 |
| `workflows/case-review.ts`、`tests/case-review.test.ts` | 按 V2D 蓝盒虚构样例独立编写离线规则与反例，MIT，无新增依赖或外来案例 | 仅限固定合成资料，不含真实模板、授权或法律意见 |
| 样式、图标与标志 | 新绘制 SVG、手写 CSS、系统字体，不复制旧版图标或打包字体 | 核对名称与图形使用权，检查实际安装包和网页资源 |
| 本机环境 | 本机服务使用 Node.js 内置模块及独立构建的 React 客户端。PostgreSQL 模式使用独立安装的 pg，详见下表 | 若随包分发运行时或基础镜像，单独清点版本、原文与通知 |
| D5B 离线回执 | `business/receipts.ts`、`tests/receipts.test.ts` 依据本项目 D5A 判定表和虚构算例独立编写，MIT，仅用 Node.js 内置模块 | 无外部资产或真实凭据，复核合成范围与交付清单 |
| DSH | [官方 SDK 参考版本](https://github.com/deepseek-ai/deepseek-harness/tree/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/sdk) 的协议行为，未捆绑二进制、源码、插件或补丁 | 锁定实际版本、校验哈希、依赖及许可，验证无工具启动器和运行隔离 |
| V6A 单机演练 | `business/rides.ts`、`tests/rides.test.ts` 依据本项目 D3A 合成算例及任务要求独立编写，MIT，仅使用 Node.js 内置模块 | 核对合成凭据与清单，无真实账单、旧实现或外部资产 |
| K3B · `knowledge/validity.ts` 与 `tests/knowledge-validity.test.ts` | 按本项目 K3 日期契约独立编写，复用本库 policy，样例与测试日期均合成，MIT | 核对双日矩阵及三处登记，不含外部资料、依赖或授权判断 |
| 测试资料 | 虚构制度、角色和情境，合成子进程与回执 | 禁用真实人员资料、内部密钥、未获授权的政策与案例 |

## M2 新增依赖

| 名称 | 用途与来源 | 许可及交付方式 |
| --- | --- | --- |
| [pg 8.16.3](https://www.npmjs.com/package/pg/v/8.16.3) | PostgreSQL 业务库和临时库测试 | MIT，未将安装目录或源码提交到本树。其传递依赖包含 MIT 和 ISC，按锁文件保留各自声明 |
| [TypeScript 5.9.3](https://www.npmjs.com/package/typescript/v/5.9.3) | 严格类型检查 | Apache-2.0，仅开发 |
| [@types/node 24.10.1](https://www.npmjs.com/package/@types/node/v/24.10.1) 和 [@types/pg 8.15.6](https://www.npmjs.com/package/@types/pg/v/8.15.6) | 接口类型 | MIT，仅开发 |
| [PostgreSQL](https://www.postgresql.org/about/licence/) | 外部安装。首次验证使用 17.12，本地测试环境通过 [二进制发行包](https://www.npmjs.com/package/@embedded-postgres/linux-x64/v/17.12.0-beta.19) 提供工具 | 服务器和依赖按各自条款。未加入项目依赖或随本分支分发 |

[锁文件](../package-lock.json)包含 npm 包的已解析版本、下载来源和完整性校验值。未修改外部包。首次验证使用的临时数据库程序仅属于测试环境。发布制品前仍需根据实际包含的组件生成许可原文、归属通知和组件清单。

## M2 第二批依赖与边界

| 组件 | 选择及来源 | 许可与范围 |
| --- | --- | --- |
| [React](https://github.com/facebook/react) 与 React DOM 19.3.1 | 单套双工作台与交互状态 | MIT，构建输出 `THIRD-PARTY-NOTICES.md`，随浏览器资源保留 |
| [Vite 8.4.2](https://github.com/vitejs/vite)、React 插件 6.3.1、tsx 4.23.15、jsdom 31.2.0、Testing Library DOM 10.4.2 与 React 16.3.3、对应类型包 | 构建、测试、类型检查 | 直接包为 MIT。主锁文件中的开发工具传递依赖另有 Apache-2.0、BSD-2-Clause、BSD-3-Clause、ISC、BlueOak-1.0.0 和 MPL-2.0。Lightning CSS 及平台包仅用于构建 |
| [openid-client 6.9.1](https://github.com/panva/openid-client) | 企业登录协议、令牌与签名校验 | MIT，传递依赖按原许可，企业服务需保留相应声明 |
| [官方 DSH](../runtime/README.md) 和 Cordis | 仅在选装时由[独立锁文件](../runtime/official/package-lock.json)解析 | 13 个直接依赖为 MIT。传递依赖另有 0BSD、ISC、BSD-3-Clause、Apache-2.0。变更前复核新增许可 |

主锁文件记录 144 个外部包条目，独立锁文件记录 116 个，包括可选平台包。两份锁文件均指向 npm 官方源，记录 SHA-512。未提交安装目录、构建物或上游源码。许可记录来自包声明，不等于发行物审计。Vite 生成的声明仅覆盖客户端构建范围。服务端、运行器、基础镜像和安装包要按实际分发内容另列完整清单与通知。

## M2 第三批增量

[模型连接](../gateway/README.md)、临时正文传递、停止和重试由本分支实现。使用 Node.js 的 HTTP、流、文件和子进程能力。第三批没有新增 npm 依赖，两个锁文件不变。官方 DSH 的可选适配代码只订阅已安装组件的事件，未改动上游软件包。测试只访问本机合成端点。[DeepSeek Messages](https://api-docs.deepseek.com/guides/anthropic_api/) 仅作接口参考，未把第三方服务或模型权重加入发布物。

## M2 第四批增量

[路由目录](../gateway/index.ts)、[Chat Completions 文本适配](../gateway/chat.ts)、会话绑定、页面控件、数据库升级和合成测试由本分支独立实现。接口核对参照 [DeepSeek Chat](https://api-docs.deepseek.com/api/create-chat-completion)、[Messages](https://api-docs.deepseek.com/guides/anthropic_api/) 和 [OpenAI Chat](https://platform.openai.com/docs/api-reference/chat/create)。没有新增第三方依赖、第三方示例源码、推理引擎、模型权重或授权凭据。两个锁文件保持不变。第三方服务的使用条款和数据处理约定需按服务单独核验。

## M2 第五批增量

模型管理、按组织计量、开场白与快捷问题、文件导入、ZIP 受限读取、DOCX 提取、分段去重、撤回和测试由本分支独立实现。未引入旧版代码、模板、模型或素材。

为避免用正则表达式处理复杂 XML，服务端使用事件式 XML 解析器 [saxes 6.0.0](https://github.com/lddubeau/saxes/tree/211fa0ebec9b628affc09219199639887174bfc3)，其传递依赖为 xmlchars 2.2.0。两者此前已在开发依赖树中，本次转入运行依赖。主锁文件固定版本和 SHA-512，未增加新的外部包条目。saxes 的包声明为 ISC，上游 LICENSE 另载相关 ISC 与 MIT 声明。xmlchars 使用 MIT。已收录[两项依赖的通知原文](../knowledge/THIRD-PARTY-NOTICES.md)，分发服务端时须随包保留。Vite 客户端通知不覆盖服务端。

## 独立交付工具与数据边界

源码导出、依赖核查、数据库识别与测试均为本项目编写。使用 Node.js 内置模块和现有 PostgreSQL 客户端，导出与部分集成测试调用本机 Git。没有新增 npm 包。交付时保留本页、MIT 原文及第三方通知。依赖清单包含可选平台项，与实际安装数量分开报告。

## 单机独立部署与协作

广场、协作、流程版本与内审、定时任务、附件与个人备忘、签名中继、受限 HTTP 与 MCP 服务、部署包装、容器配置、整库恢复演练脚本均在当前独立工程编写。采用合成用户与虚构条款，未引入额外 npm 依赖。恢复工具保管外部提供的 PostgreSQL 转储件，目标数据库还原须使用匹配工具。

Docker 构建依赖官方 Node.js 24.24.0 Debian trixie、Debian 构建工具与 PostgreSQL 17。运行阶段使用官方 Node.js slim，可选 PostgreSQL 17.12 独立服务。仓库不含上述镜像。镜像使用方留存实际拉取摘要、运行层软件清单和许可，重新分发前按实际镜像核对。镜像标签与源码锁文件是分开的版本边界。

## 独立仓库的后续变更

以独立仓库的 `3abee6d` 为业务基线继续开发。知识换版、调休快照、复核改派与修订、恢复演练及浏览器验收均使用本项目接口和虚构数据编写。未新增运行依赖或引入旧仓库文件。验收调用构建机提供的 Chrome 与 ChromeDriver，数据库转储工具使用 PostgreSQL 镜像所含版本。新增验收代码列入源码清单，不打包浏览器及驱动。

合并统一存储时以本项目主线 `f2ec2e1` 为基线，新增工作日历、复核表单的 PostgreSQL 迁移与真实数据库用例，统一两种正式入口的 Compose 连接和整库恢复演练。测试仅使用临时库及合成凭据。

知识图谱首版由本项目独立定义业务词表、约束、检索与证据界面。示例为合成的事项、制度和办理材料。断言与引文同库，不导入外部图谱、模型、旧项目抽取规则或样例。未新增 npm 依赖。

PostgreSQL 图谱检索沿用自研本体与证据规则。`postgres/graph.ts` 使用现有 pg 驱动和 Node.js 内置摘要函数实现候选查找、类型化出边及来源回读。测试资料为合成示例。未新增第三方依赖、扩展或图数据库服务。

本次范围标注、对话澄清和旧会话核验基于本项目现有本体、检索及授权接口独立编写。异地参会、调动材料和分公司名称均为合成示例。沿用既有依赖与交付清单。

## 发布检查

1. 当前 MIT 版权行采用 `SiSpace contributors` 作为开发阶段的集体署名。对外发布前由项目方核准权利主体、范围和第三方声明。保留正确通知，不把第三方及历史版本概括为 MIT。
2. 新增外部内容时记录来源 URL、不可变版本与摘要、许可表达式、原始声明、修改和用途、进入的制品、审核结论。权属不清则隔离。
3. 从已审定提交导出干净的源码快照，在隔离构建环境重新打包。排除 Git 历史、运行数据、缓存、未批准的模型与打包资源。由干净环境分别验证源码、镜像、安装包和插件。
4. 对实际制品生成组件清单与许可通知，执行哈希、相似文本、图像和人工复核。保留提交、工具版本、构建日志、清单、摘要与批准记录。发布前的私有工程验收不构成独立权属鉴定或公开发布批准。

## 并行分工

[模块分工](module-assignments.md) 由本项目依据现行架构、模块接口和业务验收目标编写。未引入外部代码、依赖或数据。

## 知识适用规则与质量验证

本项目在现有知识模块上独立编写领域词表、标识和日期条件、近义词、候选提取、上一版标注快照、关联浏览、体检、对照试查、内网浏览器请求标识后备实现及自动化用例。未引入新依赖、模型权重或外部业务资料。合成案例仅用于验证检索与拒答，不代表真实人员或正式政策。模型验证使用已锁定的官方 DSH 和本地合成回执，独立的远程服务条款与数据授权由部署方核对。

### PostgreSQL 单一存储与 PC 工作台

临时集群生命周期 [postgres/temporary.ts](../postgres/temporary.ts) 从本项目的独立验收脚本抽出，供本机演示和测试复用。[tests/fresh.ts](../tests/fresh.ts) 为本项目新编的隔离数据库样本工厂，仅在测试中使用。原有备用驱动、旧本地目录校验、单独文件账本和对应恢复脚本已移除。浏览器布局和验收脚本沿用本项目设计。演示镜像使用与构建镜像同源的 Debian PostgreSQL 17 软件包。未增加 npm 依赖、模型、业务资料或外部界面资产。

## 并行开发与项目验收记录

[路线图](roadmap.md)、[工程标准](engineering.md)及 [K1](tasks/k1.md)、[G1](tasks/g1.md)、[B2](tasks/b2.md)、[F1](tasks/f1.md)、[H1](tasks/h1.md)、[I1](tasks/i1.md) 六张任务卡根据当前项目的产品目标、合并记录、代码及已有模块说明整理。合成日期和数量仅作测试预期。未引入第三方实现、新依赖、业务原件或密钥。

第二阶段的 [E1](tasks/e1.md)、[J1](tasks/j1.md)、[K2](tasks/k2.md)、[R1](tasks/r1.md)、[T1](tasks/t1.md) 五张卡由项目负责人根据现有代码、首轮合成反例、知识发布问题 #16和既有路线图编写。同步登记交付路径，未引入外部实现、依赖或真实业务资料。

[G1A 联合核验](tasks/g1a.md)来自 G1 的合成回环复现与负责人裁决。只登记项目自编任务说明，未引入外部材料或运行逻辑。

[T1A](tasks/t1a.md)、[B2A](tasks/b2a.md) 和 [Q1](tasks/q1.md) 来自项目内部的合成验证，分别对应两次刷新之间重新授权、任务删除后核对创建结果和咨询跨日中断。本次登记任务说明和决策，不引入第三方实现、业务样本或依赖。

本轮 [Q0](tasks/q0.md) 和 [K2A](tasks/k2a.md) 两张派工卡依据本项目主线、K2 评审及问题 #25、#16 编写。本次新增并登记这两份文档，未引入外部源码、依赖或真实业务资料。

`postgres/publication.ts` 是 K2A 按资料发布契约独立编写的服务端实现，按 MIT 交付。

`tests/publication-fixture.ts` 是 K2A 按资料发布契约独立编写的合成回归与验收支持代码，按 MIT 交付。

`tests/knowledge-publication.test.ts` 是 K2A 按资料发布契约独立编写的合成回归与验收支持代码，按 MIT 交付。

[Q2](tasks/q2.md) 根据本项目主线 90bea9b 的会话、流式响应与原键处理、Q1 跨日回归以及负责人验收决定独立编写。本次仅新增任务卡，未引入外部实现、依赖或真实业务数据。

[B2B](tasks/b2b.md) 根据本项目 [B2A 双标签实证](tasks/b2a.md)、主线 113aaad 的任务表单与界面测试及负责人裁决独立编写。仅新增派工文档，未引入第三方实现、依赖、业务数据或凭据。

[T3A](tasks/t3a.md) 依据本项目主线 5141c71 的合成会话复现及负责人审定方案独立编写。任务登记不引入外部实现、第三方依赖或真实业务资料。

`postgres/corrections.ts` 根据 T3A 的本人数量更正与历史证据隔离要求独立实现，复用本项目会话查询与权限核验，按 MIT 交付。

`tests/corrections.test.ts` 为本项目 T3A 合成数量更正、回放及隔离用例，未使用真实业务样本，按 MIT 交付。

[T3B](tasks/t3b.md) 根据本项目 T3A 和两轮合成盲评结果独立撰写，按 MIT 交付。仅登记设计，不引入脚本、盲评样本、真实资料或依赖。

[产品地图与产品验收卡 P1](product-map.md) 根据本项目现行代码、已确认的推进要求和验收记录独立撰写，按 MIT 交付。未引入旧实现、真实业务数据或新依赖。

[A2 责任归集](tasks/a2.md) 根据本项目现有授权流程、合成演示和独立走查记录撰写，页面、样式与测试独立实现，按 MIT 交付。未引入原版源码、素材、真实业务样本或依赖。

[换机交接](handoff.md) 依据本项目派工、GitHub 记录、合成验收和负责人交接要求独立撰写，按 MIT 交付，未引入旧仓库材料、凭据或真实数据。

[C4A](tasks/c4a.md) 根据本项目 O1-7、协作与私聊接口及负责人派卡独立设计，按 MIT 交付。仅新增设计文档，示例为合成内容，无第三方实现、依赖或业务资料。

[A2B](tasks/a2b.md) 依据本项目六类流程与负责人核准的本人核对需求独立编写，按 MIT 交付。仅新增本卡，使用合成样例，无新增依赖或外部材料。

[K2b 多文档导入](tasks/k2b.md) 根据本项目 O1-3、现有导入接口与合成用例独立编写，按 MIT 交付。未引入外部实现、素材、业务原件或依赖。

[A3B](tasks/a2.md) 的 workflows/procedure.ts 与 web/procedure.tsx 按已评审的本项目 A3A 契约独立实现，合成示例取自该卡续签及考勤测试向量。MIT，无新增依赖或外部资产。

T3C 的 `postgres/drafts.ts` 按本人选材和同稿续写需求独立实现，复用本项目证据规则、Node.js 内置摘要与现有 PostgreSQL 驱动。按 MIT 交付，只用合成对话测试，无新增依赖或外部素材。

### D3B 合成事项登记

`business/outbox.ts` 依据本项目 D3A 业务约束和 D1 边界独立编写，采用 MIT。仅用 Node.js 内置加密模块和现有 PostgreSQL 状态连接。样例、申请和故障均合成，未引入外部资产或依赖。

`gateway/reconciliation.ts` 和 `tests/reconciliation.test.ts` 按 [F2A 合成账本](tasks/f1.md#可复算的最小账本) 独立编写，按 MIT 交付。只使用本项目虚构的调用和账单、Node.js 内置测试及断言，无新依赖、真实账单、外部服务或旧版实现。

K7B 的 `knowledge/branch-comparison.ts` 和 `tests/branch-comparison.test.ts` 依据本项目 K7A 纸面流程与合成数字独立编写，按 MIT 交付。无外部代码、依赖或真实资料。

[B4B](tasks/b2.md) 的 `schedules/alerts.ts`、`tests/alerts.test.ts` 依据本项目 B4A 合成契约独立编写，按 MIT 交付。仅使用虚构事件和 Node.js 内置测试工具，无新增依赖、旧实现或外部资产。

LAN UAT 的 platform/retrieval.ts、tests/lan-retrieval.test.ts 与 docs/tasks/uat-retrieval.md 依据本次批准的接口和本库检索规则独立编写，MIT。只用内置模块及合成数据，无新增依赖、旧实现或实际凭据。

## 社区源码快照

首次公开版沿用 SiSpace contributors 的 MIT 声明及第三方归属。发布整理包括将检索组织改为部署方显式配置、使用虚构地址和租户示例、移除内部协作链接及整理公开文档。私有开发历史、线上配置和运行数据均不随源码分发。
