# LAN UAT 本人咨询向量排序

基线 c5e62ebb1564454e2464f84744d43defdefebc33。按项目负责人本次派工，由本卡执行人独立开发并串行维护来源清单，仅本地提交。

部署方指定组织中有权咨询的 Web 用户沿用原入口。仅在图谱未取到直接依据且原关键词门槛通过时扩大候选。原键登记后，在事务外批量向量化、按余弦筛选、重排。两次发送前复核，撤权或资料变化停止。远端失败保留本地结果。同键回读不重发。无迁移、无新接口、不调用真实模型。

按负责人确认，仅 LAN 同时加载 models.json 且使用远程生成时启用。database.url 同目录的 retrieval.json 与 retrieval.key 使用应用属主、0600 普通文件。缺少检索配置时保留原流程，配置错误时阻止启动。停服移走 retrieval.json、重启即可回退。下例中的 `demo_north` 为虚构组织，部署时替换为获准的组织标识。文件存在时必须填写单个 `organization` 字符串，限 1 至 48 个小写英文字母、数字、下划线或连字符，禁止列表和通配符。按目录映射的租户 ID 精确匹配，不授予咨询权限。密钥单独提供。

```json
{"organization":"demo_north","baseURL":"https://api.siliconflow.cn/v1","keyFile":"/run/sispace-lan/retrieval.key","embedding":{"model":"BAAI/bge-m3","timeoutMs":30000},"rerank":{"model":"BAAI/bge-reranker-v2-m3","timeoutMs":10000}}
```

合成验收核对正文、顺序、原键回读、无候选、其他租户、非 Web、畸形索引与分值、两次调用间撤权。未做真实模型、Docker、部署或线上验收。

Node 24.24.0，离线 npm ci、构建、来源检查、类型检查通过。临时 PostgreSQL 17.10 下 lan-retrieval、knowledge-graph、knowledge-index、container、stream 共 45 通过、0 失败、11 跳过。未启用官方 DSH 集成。排序测试使用替代 fetch 与本地摘录回答器直接验证工作区，真实 LAN 生成链路待联合验收。

## MIT 开源准备

本卡执行人于 2026-12-14 在 `t3/configure-retrieval-organization` 认领，基线 `387fe2316a2d4825ed7689fd3103259edd08a8c1`。计划按目录规则校验部署方指定的单一组织，保留原租户隔离与撤权检查，替换部署文档和测试中的内网示例。仅本地提交。

本轮已完成。Node 24.24.0 离线安装、来源检查、类型检查和构建通过。临时 PostgreSQL 17.10 运行 `lan-retrieval` 与 `container`，8 项全部通过。覆盖两种组织映射、缺文件禁用、无效配置在映射前拒绝、跨租户隔离、撤权和私网地址格式。未改数据结构或授权，未跑全量、Docker、真实模型或线上验证。
