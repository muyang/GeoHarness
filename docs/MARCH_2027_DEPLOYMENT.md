# 2027 年 3 月上线：Rust GeoHarness 资源评估与升级计划

编写日期：2026-12-23（2026-12-24 更新 239 直连方案）
适用范围：Rust GeoHarness 控制面、GeoNodes、239 Geo-SDG 接入、138 主地球集成。  
关联文档：[Geo-SDG 239 原生直连与完整能力调用](agents/SDG_239_DIRECT_INTEGRATION.md)、
[部署运维](DEPLOYMENT.md)。

> 本评估基于仓库内现有 Rust 实现、2026-12-20 的 benchmark 证据和 2026-12-23 的本地
> 状态文件实测。**目标用户量/并发量还没有业务输入**；下面的 Pilot / Launch / Peak
> 三个档位是容量规划假设，需由产品方确认后按公式重算。本文把“已实现”和“建议在
> 3 月前完成”分开写，避免把规划项当成已交付项。
>
> **2026-12-24 修订：** 239 已启用 CORS 与 `X-API-Key` + 138 SSO Bearer
> 双凭据；GeoHarness 已完成 `sdg_239` 原生直连、设置页 SSO Token 获取和
> `/api/sdg/*` 能力镜像，并用真实账号/真实 239 进行 E2E 验证。**旧 sidecar 不再是
> 主路径**；下文仍提到的 gateway 部署、gateway 资源和 gateway 联调按“旧可选方案”
> 理解。

## 0. 结论先行

1. **代码已经能跑 SDG 原生直连与多智能体任务的后端主链路**：239 双凭据
   `sdg_239` Agent 节点、同步 `/api/agent/chat` / `/api/agent/query`、
   `/api/sdg/*` 22 项工作台能力镜像、
   异步 `/api/agent/tasks`、多节点健康/故障转移、任务取消/恢复、幂等重放，以及
   独立任务持久化文件。见 [docs/agents/SDG_239_DIRECT_INTEGRATION.md](agents/SDG_239_DIRECT_INTEGRATION.md)。
2. **3 月上线最大的技术风险不是 Agent CPU，而是主状态文件。** 本地
   `data/store.json` 已有 **229 MB**，102 个 run 的 `evidence` 合计约 **250 MB**；
   当前实现每次保存都会序列化并重写整个状态文件。若 300 运行/日、平均
   2.45 MB evidence/运行进入正式环境，90 天后 store 约 **66 GB**，每次用户登录、
   对话、任务进度保存都会重写这 66 GB。**必须在 3 月前把 run evidence / 产物从
   `store.json` 分离（最好进入对象存储），否则不能按正常并发上线。**
3. Agent 任务已经单独写入 `agent-tasks.json`，不会进一步放大主 store；但
   run evidence 的分离是独立且更紧急的工作项。
4. 为了 3 月上线，建议采用 **“单活控制面 + 主备 + 对象存储 + 多 GeoNode +
   239 原生直连”** 的安全拓扑；**在状态存储迁移完成前不要在 API 上做多活**。
   只有在状态迁移到 PostgreSQL/Redis（或等价共享存储）后，才考虑 2 个以上 API
   副本和真正的跨云弹性。
5. 建议的 Launch 档目标：1,000 注册用户、200 DAU、30 并发对话、2,000 次
   Agent 调用/日、300 次 GeoHarness 运行/日。按现有 benchmark 的 102 秒/运行
   粗估，需要约 **3 台 8 vCPU/32 GB GeoNode 计算节点**（含冗余）和 **1 台数据缓存
   节点**；API 约 **4 vCPU/16 GB**，239 由对方平台维护、不再预留 sidecar 资源；对象存储
   建议起步 **2 TB**（另配 2 TB 备份）。详细分档见第 4 节。

## 1. 当前实测基线

来自仓库本地状态文件（`data/store.json`，2026-12-23）与 2026-12-20 phase-8
benchmark 证据。它不是生产负载预测，但暴露了真实的量级和瓶颈。

| 指标 | 实测值 |
| --- | --- |
| `data/store.json` 大小 | 229 MB |
| `data/` 总占用 | 3.1 GB（其中 `data/runs` 2.2 GB） |
| run 数 | 102 |
| plans / tasks / jobs / cards / sessions | 498 / 505 / 429 / 828 / 158 |
| runs 的 evidence 总量 | 约 249.6 MB；平均约 2.45 MB/run，最大约 37.1 MB |
| run 输出目录平均大小 | 约 5.3 MB/run，最大约 68.6 MB |
| phase-8 30-case 全量 benchmark | 30 次运行合计约 51 分钟；平均约 102 秒/次，最大约 685 秒/次 |
| 基准结果 | discovery 30/30、composability 30/30、execution 29/29、acceptance 29/29 |

当前控制面的事实（代码层面）：

- Rust API 是单进程、`std::sync::Mutex` 包裹一个完整 `State`；每次 `store.save`
  都会把整个 State 序列化成 JSON、写临时文件并 fsync、rename。
- 每个 run 的 evidence 不仅写盘到 `data/runs/<id>/`，还内嵌在 `store.json` 的
  run 记录中。`evidence` 单条可到 MB 级，包含步骤输出（如 GeoJSON feature）。
- 现有 run 读取/报告/结果发布/看板/协作链路大量直接读取 `run["evidence"]`，因此
  **不能只删字段**；分离时必须同步改造读写。
- 并发旋钮：`GH_RUN_PARALLEL=6`、`GH_NODE_CONCURRENCY=4`、`GH_JOB_PARALLEL=3`；
  新 Agent 任务默认 `GH_AGENT_TASK_CONCURRENCY=4`、队列 100、保留 200 条。
- 当前 `/api/runs` 在请求内执行 run（或返回已完成 job），批量/扫参才有后台 job；
  Agent 任务是异步队列并且有可恢复状态。
- 当前没有数据库、没有多副本控制面、没有对象存储抽象；`docs/DEPLOYMENT.md`
  也明确写了这些是已知限制。

## 2. 容量假设和三档目标

假设每日活跃窗口约 10 小时，峰值系数 3；平均 run 时长、输出和 evidence 取自
第 1 节。若目标不同，按下面公式调整：

```text
并发 run ≈ 每日 run 数 × 平均 run 秒数 / (10 × 3600) × 峰值系数
对象存储日增 ≈ 每日 run 数 × (5.3 MB 输出 + 2.45 MB evidence)
证据文件日增 ≈ 每日 run 数 × 2.45 MB
并发 Agent 调用 ≈ 每日 Agent 调用数 × 平均 Agent 秒数 / (10 × 3600)
```

| 假设 | Pilot（试点） | Launch（建议 3 月配置） | Peak（上线周/增长） |
| --- | ---: | ---: | ---: |
| 注册用户 | 200 | 1,000 | 2,000 |
| DAU | 50 | 200 | 500 |
| 并发对话框 | 10 | 30 | 80 |
| Agent 调用/日 | 500 | 2,000 | 5,000 |
| 复杂 Agent 任务/日 | 5 | 30 | 100 |
| GeoHarness 运行/日 | 50 | 300 | 800 |
| 平均 run 时长（benchmark） | 102 s | 102 s | 102 s |
| 峰值并发 run（公式） | 0.43 | 2.55 | 6.8 |
| 对象存储日增（run 产物 + evidence） | 0.39 GB | 2.31 GB | 6.16 GB |
| evidence 日增 | 0.12 GB | 0.74 GB | 1.96 GB |
| 90 天对象存储占用（仅 run 产物+evidence） | 35 GB | 208 GB | 554 GB |
| 设计用于 239 的并发 Agent 请求 | 5–10 | 15 | 30 |

注：

- “峰值并发 run”只是资源估算的吞吐近似，不等于节点数；每个 run 可以启用多个
  并行步骤，节点还有自己的并发度。
- 如果 `GH_AGENT_TASKS_KEEP` 保留的 200 个任务携带较大 cards/result，应在压测后
  调整任务保留数；任务文件与主状态分开，但不能无限增长。
- 239 的 LLM 并发能力是关键外部约束，本表只给 GeoHarness 侧需要承载的并发目标；
  需要 239 团队按其实际模型吞吐确认。

## 3. 目标架构（3 月建议）

```text
                   ┌───────────────────────── 138 / 主控制面 ─────────────────────────┐
用户浏览器 ──TLS──▶ │ Nginx / Web 静态资源                                      │
                   │ Rust GeoHarness API（当前只允许 1 个 active）              │
                   │   ├─ store.json（用户/项目/卡片/计划/run 索引）             │
                   │   ├─ agent-tasks.json（Agent 任务状态）                     │
                   │   ├─ run 产物与 run evidence（建议迁对象存储）               │
                   │   ├─ GeoNodes（内网 GeoMCP）                               │
                   │   └─ sdg_239 原生直连（API Key + 138 SSO Token）           │
                   └────────────────────────────────────────────────────────────┘
                              │                                   │
                              │ 内网/VPN                          │ 内网/VPN
                              ▼                                   ▼
                   ┌──────────────────────┐          ┌──────────────────────────────┐
                   │ 弹性云 GeoNodes       │          │ 239 主机                     │
                   │ 计算节点（可伸缩）     │          │  239 Geo-SDG 平台 :8093      │
                   │ 对象存储 / 共享数据    │          │  X-API-Key + 138 SSO Token   │
                   └──────────────────────┘          │  IP 白名单（138 后端）       │
                                                      └──────────────────────────────┘
```

### 3.1 控制面

- **当前代码**：只允许单活 API。状态在进程内存 + 一个 JSON 文件，两个副本会出现
  写冲突。不要用轮询式负载均衡把同一个 store 挂给两个写进程。
- **3 月安全方案**：一个 active API，另备一个冷/温备机；对 `store.json`、
  `agent-tasks.json`、run 目录、uploads、workspaces 做一致性备份/复制。
  切换时用 DNS/负载均衡或 keepalived 更新入口。恢复演练必须在 2 月完成。
- **3 月后可选方案**：将控制状态迁到 PostgreSQL，将 run evidence/产物迁到对象
  存储，加 Redis 做队列/会话缓存。完成之后才可以做 active-active 的 API 副本。
- API 主机建议：active 4 vCPU / 16 GB / 200 GB SSD；温备同配。当前 store 229 MB
  在 16 GB 内没有问题，但承载证据的内存模型会增加内存；这是 evidence 分离的
  另一个原因。
- 如果要求 3 月前就实现 API 多活，必须同步做状态存储迁移；仅加副本不解决问题。

### 3.2 239 原生直连

- **当前主路径**：GeoHarness API 进程内 `sdg_239` 适配器直接调用 239 的
  `X-API-Key` + 138 SSO Bearer Token；不需要在 239 主机部署 gateway 进程。
- 239 侧只需要放行 138 后端到 239 的内网访问；GeoHarness 侧由管理员在
  Settings → Network 保存 239 地址、Agent API Key 和 SSO Token。Token 当前
  24 小时有效，过期后重新授权；运维需准备账号和轮换责任人。
- 两把逻辑上独立的密钥：239 Agent API Key（GeoHarness→239）和
  `GH_AGENT_INTEGRATION_KEY`（138 主地球/服务→GeoHarness）。都只在服务端保存，
  不进入浏览器。
- 如果保留旧 sidecar 作为降级路径，仍需按旧文档为 gateway 预留 2×2 vCPU/4 GB
  和 0600 环境文件；它不是 3 月新部署的必需组件。
- 239 平台本身不在本仓库；其 CPU/GPU、LLM token 限流和并发必须由 239 团队按
  `设计 Agent 并发` 确认。至少预留 4 vCPU/16 GB 级 headroom 供 Agent/检索服务，
  但这不是对 239 的完整容量评估。

### 3.3 GeoNodes 与弹性算力

- 当前 Rust 执行器通过 GeoCard 的 `invocable.binding` 把步骤绑定到具体节点；
  节点列表主要来自 `GH_PEERS` / `GH_NODES`，不是通用的动态调度池。
- 3 月建议：
  - 至少 3 台计算节点（Launch 档），每台 8 vCPU / 32 GB / 200 GB SSD；
  - 1 台数据/缓存节点 8 vCPU / 32 GB / 2 TB SSD（如对象存储延迟足够，可减小
    本地缓存盘）；
  - 计算节点使用相同镜像、相同 GeoNode 版本和相同卡片目录，避免计划绑定到
    旧版本节点。
- 弹性：短期在一个节点前面放一个**稳定入口的 compute GeoNode**（或负载均衡的
  等价物），由它承接固定卡片并转发给弹性 worker；长期需要让计划支持节点组/
  副本绑定，或引入控制面的动态节点注册与健康调度。
- 259/239 这些外部 GeoNode 由其他团队提供，其容量不包含在本表内；它们也应
  纳入健康检查和告警。
- GPU：当前 GeoHarness 的常用 GeoNode 路径是 CPU/HTTP 型（LLM 在外部 239 或
  LLM provider），没有强制 GPU 需求；如果 3 月加入本地遥感推理/栅格大模型，
  再单独加 GPU 节点，不要默认给所有节点配 GPU。
- 写入配额：现有 Plan 限制对云存储容量（Free 1 GB / Pro 20 GB / Team 100 GB）
  和 `runsPerDay` 有约束；上线前要按场景核对套餐与配额，防止免费用户把对象
  存储或 LLM 调用打满。

### 3.4 存储

| 数据 | 3 月建议 | 说明 |
| --- | --- | --- |
| `store.json` | 3 月前将 run evidence 分离；若暂不迁移，至少准备 300+ GB 高速盘并严格限制留存（不推荐） | 当前每次保存全量重写，3 月不可持续 |
| run 产物 | 对象存储 1–2 TB 起（Launch; Peak 3–5 TB） | 90 天热留存；超过后归档/生命周期 |
| run evidence | 与 run 产物同生命周期；建议独立对象前缀/桶 | 分离后不再进入主 store |
| `agent-tasks.json` | 独立卷/对象前缀，保留 200 条任务记录 | 已实现独立文件；当前默认与 store 同目录 |
| uploads/workspaces | 300–500 GB 起（Launch） | 配额与 GC/清理策略要上线前确定 |
| 备份 | 2 TB 起，独立地域/账号，版本化 | 备份加密；至少每月一次完整恢复演练 |

**关键约束**：3 月不能继续把 evidence 当主 store 的一部分。观测数据已经说明，
102 个 run 的 evidence 就有约 250 MB；正式环境只有几百个 run 后，任何一次
登录/聊天都会触发数百 MB 甚至 GB 级的全量序列化。**这项应先于 239 联调节点
之外并行推进。**

### 3.5 网络和跨云

- 138、239、弹性云三者之间使用内网/VPN/专线（WireGuard/IPsec 均可）；不要
  把 GeoHarness API、GeoNode 或 239 平台管理接口暴露到公网。
- 239 只允许 138 后端使用双凭据调用其 API；GeoHarness 的反向登录/服务密钥只
  允许 138 主地球后端出口 IP。旧 sidecar 若保留，只让 138 后端访问其端口。
- 3 月目标带宽：内网 1 Gbps；138↔239 专用链路至少 100 Mbps、RTT 建议 <50 ms；
  LLM/239 Agent 的端到端预算由 `GH_AGENT_*` 控制（同步总预算 130 s、单步 240 s）。
- 跨云 GeoNode 的 GeoMCP 调用需要允许出站端口、密钥和 DNS；对象存储使用
  TLS、生命周期、版本化和跨域复制。
- 239 网段改造（文档提示 192.168.100.239 → 192.168.103.239）时用 DNS
  名和配置中心管理，避免在多个节点配置中写死 IP。

## 4. 资源分配表

单位：vCPU / 内存。默认不包含 239 平台现有资源、现有网络设备和 Cloud 费用。
“温备”与“active”不要求双活，按主备切换使用。

| 组件 | Pilot | Launch（建议 3 月） | Peak |
| --- | --- | --- | --- |
| Rust API active | 2c / 8 GB / 100 GB SSD | 4c / 16 GB / 200 GB SSD | 8c / 32 GB / 200 GB |
| Rust API 温备 | 可选 | 4c / 16 GB / 200 GB | 8c / 32 GB / 200 GB |
| 239 原生直连 | 0 额外进程（API 内） | 0 额外进程（API 内） | 0 额外进程（API 内） |
| GeoNode compute | 2× 8c / 32 GB / 200 GB | 3× 8c / 32 GB / 200 GB | 6× 8c / 32 GB / 200 GB |
| GeoNode data/cache | 1× 4c / 16 GB / 1 TB | 1× 8c / 32 GB / 2 TB | 1× 8c / 32 GB / 4 TB |
| 对象存储 run/evidence/uploads | 0.5 TB | 2 TB（建议） | 5 TB |
| 备份/异地 | 0.5 TB | 2 TB | 5 TB |
| Ops/监控（Prometheus/Grafana/日志） | 可与 API 共机 | 2c / 4 GB / 100 GB | 2c / 8 GB / 200 GB |
| 239 主机（含 239 平台） | 现有配置，确认 LLM 并发和双凭据 API | 现有 + SSO/API 并发 headroom；不再预留 gateway | 现有 + 扩容/LLM 并发 |
| 数据库（可选目标） | 无 | 可选 PostgreSQL 4c/16 GB/200 GB SSD；Redis 2c/8 GB | 必须：PostgreSQL + Redis + 读副本/HA |
| 网络 | 100 Mbps | 1 Gbps 内网/VPN | 1 Gbps+ |

补充：

- Launch 档不含 239 主机、现有外部 GeoNode 和 239 LLM 物理/推理资源；这些由
  对应团队确认。
- 温备和数据库/Redis 是 HA 目标，不是当前代码已经具备的自动能力。若 3 月不
  做状态迁移，请把温备配置为磁盘/数据复制，且明确“单活”约束。
- 对象存储的 2 TB 建议是“90 天 run 产物+evidence（约 0.21 TB）+ uploads/
  workspaces+headroom”；如果每 run 的平均产物或留存时间高于本评估假设，应按
  第 2 节公式上调。
- GeoNode 规格是通用 CPU/IO 型估算；具体 raster/vector 任务若显著更重，应以
  真实 benchmark 的 p95 时长修正。现有 benchmark 最大单 run 685 秒，说明长尾
  需要预留冗余。

## 5. 任务分发、过程管理和已经完成的升级

### 5.1 已实现（本次代码）

- **Agent 节点多节点接入**：`GH_AGENT_NODES` 支持多个节点，按 capability/
  region 选择；健康优先，同组轮转；连接错误/5xx/超时尝试下一个候选节点。
- **239 原生直连**：`sdg_239` 在进程内完成 239 Supervisor + query/spatial/
  knowledge/web 的统一合成；`/api/sdg/*` 镜像评估、分析、图表、空间、知识库、
  兼容数据、用户记忆和报告能力；使用 239 API Key + 138 SSO Token 双凭据。
  `gh-sdg-gateway` 旧 sidecar 仍可选。
- **同步 Agent 接口**：`/api/agent/chat`、`/api/agent/query`，支持用户 Cookie 和
  服务集成密钥；按用户/服务隔离 239 session_id；返回统一 answer/cards/actions/
  references/error 结构。
- **异步多智能体任务**：任务有队列、并发限制、依赖 DAG、步骤 capability 路由、
  模板引用前序答案、重试、自动/手动取消、失败或中断后 resume、服务重启后
  `interrupted` 恢复；同 `request_id` 幂等。
- **任务状态独立持久化**：`agent-tasks.json`（默认与 store 同目录，可用
  `GH_AGENT_TASKS_FILE` 指定）与主状态分离，避免每步任务进度重写大状态文件。
- **测试**：覆盖 gateway 10 项、Agent 集成 12 项、SDG 直连与能力镜像 5 项、任务单元 5 项；全工作区 406 项测试
  通过。详见交付记录和测试文件。

### 5.2 3 月前必须做（按优先级）

1. **（P0）run evidence/产物外置 + 状态文件瘦身。** 目标是 `store.json` 只保留
   小型索引/元数据，evidence/产物写入独立文件或对象存储，读取时按需加载；
   不能继续在每次保存时全量重写 229 MB+。这是 3 月上线前提。当前 Agent 任务
   的独立文件是同类改造的样板。2026-12-23 已修复“peer 卡片无变化仍重写”的启动
   导入问题，并让 `/api/health` 不再等待主状态锁；但 run evidence 仍在主状态里，
   启动加载也仍受 229 MB 影响，这项 P0 没有关闭。
2. **（P0）239 直连的账号/Token 运维与生产联调验收。** 2026-12-24 已使用真实
   138/239 完成 query、eval、analysis、kb、spatial、compat、memory 和设置页
   SSO 弹窗的 E2E；3 月前需要确定生产使用哪个 138 账号（建议受控管理账号）、
   API Key/SSO Token 的发放、24 小时 Token 刷新责任、239 来源白名单和并发上限。
   当前 UI 的 Token 获取依赖浏览器 SSO 登录，见
   `docs/agents/SDG_239_DIRECT_INTEGRATION.md`。
3. **（P0）备份/恢复和单活切换演练。** 备份 `store.json`、`agent-tasks.json`、
   run 文件、uploads/workspaces、密钥环境文件；执行至少一次恢复演练。
4. **（P1）239 并发与 LLM 容量确认。** 明确 Launch 档 15 个设计并发 Agent
   请求的 P95/限流策略；如果 239 的 LLM 是瓶颈，GeoHarness 增加 Agent 节点
   也无效。
5. **（P1）GeoNode 弹性策略落地。** 当前静态卡片绑定无法自然把新节点加入计划；
   3 月至少用稳定的 compute GeoNode 入口/节点组，或明确为弹性扩容配合的应用
   层转发方案。
6. **（P1）监控与告警。** 覆盖 API 健康、GeoNode/Agent 节点健康、Agent 任务
   队列等待、失败率、239 节点健康与 SSO Token 到期、LLM 429/超时、磁盘/对象存储用量，
   以及 `store.save` 的耗时/大小（分离 evidence 后应显著下降）。
7. **（P2）Agent 调用的租户级配额、费用控制。** 当前 plan 限制主要约束 runs；
   上线前给 Agent 调用也设置日配额/并发或至少租户级限流，避免单个用户消耗
   239 LLM 配额。
8. **（P1）240 卫星 Agent 的凭据与多用户边界。** 代码已有
   `satellite_external` Adapter；真实联调需要 240 的 `X-External-App-Key`、SSO
   business token 的签发/轮换方式，并确认是共享服务 Token 还是每用户 Token。
   当前没有真实凭据，不能视为上线完成。管理员可在 Settings → Network 编辑其
   地址、agentId、app key 和 token。
9. **（P2）GeoHarness 本地规划/执行器作为 Agent 接入。** 当前多智能体步骤面向
   239 及同协议 HTTP Agent；本地 Workbench 的解析/规划/运行尚未注册为 agent。
   若 138 需要“SDG 评估 + 本地 GeoHarness 空间分析”自动连续协作，这是下一步。

## 6. 3 月时间表和 go/no-go

| 时间 | 里程碑 | 退出条件 |
| --- | --- | --- |
| 2026-12-24 → 2027-01-09 | 239 直连生产运维、Token/账号轮换、并发压测 | 真实 E2E 已通过；确定管理账号/刷新责任、白名单和并发上限；日志和错误码可追踪 |
| 2027-01-10 → 2027-01-24 | run evidence/state 分离设计与实现、迁移脚本 | 新 store 体积显著下降；新/旧 run 都能读；压测验证写入耗时 |
| 2027-01-25 → 2027-02-07 | 对象存储/数据库方案决策与实施；温备/备份 | 至少完成可回滚迁移；单活切换/恢复演练通过 |
| 2027-02-08 → 2027-02-21 | 跨云网络、GeoNode 节点组、239 联合压测 | 达到 Launch 档 2× 并发；239 LLM 并发确认 |
| 2027-02-22 → 2027-03-05 | 安全评审、监控、冻结、dress rehearsal | 关键告警生效；无 P0 缺陷；go/no-go 会签 |
| 2027-03 上线周 | 小流量 → 扩大流量 | 观察 239 成功率/P95、任务队列、存储增长和错误率 |

Go/No-Go 硬条件：

- 239 原生直连已在生产网络完成真实 API Key + 138 SSO Token E2E，Token 刷新和账号责任明确；
- run evidence 已从主状态分离，或至少有经压测证明可承受的替代方案；
- 备份恢复演练通过，且单活切换有明确操作手册；
- 239 LLM 并发/配额拿到明确承诺；
- 登录、Agent 接口和关键服务没有未关闭的 P0 安全项。

## 7. 风险与建议决策

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 主 `store.json` 全量写放大 | 启动不久后 P95 延迟急剧上升，内存/磁盘持续增长 | 优先完成 evidence 外置/对象存储；短期限制留存并监控 save 耗时 |
| 单活 API/无自动 HA | 控制面单点 | 温备 + 复制/备份 + 演练；若必须 HA，提前做状态迁移 |
| 239 部署权限/白名单不确定 | Agent 能力无法上线 | 尽早同步 239 团队；保留模型/provider 规则回退；API Key 方案 |
| 239 LLM 并发不足 | 复杂任务排队、超时、429 | 确认并发/配额；Agent 任务重试、队列和 failover；按用户限额 |
| 跨云网络抖动 | 同步对话超时、产物读取失败 | 专用链路、健康检查、超时/重试、避免在同步链路上搬大文件 |
| GeoNode 静态绑定/节点目录漂移 | 加节点不能自动分摊负载，计划绑定失败 | 统一镜像/目录；稳定 compute 入口；后续做节点组/动态调度 |
| Agent 任务在重启后中断 | 用户看到未完成任务 | 已有 `interrupted` 状态 + resume；监控提示调用方重新提交/恢复 |
| 配额/费用 | LLM token 或存储费用超预算 | 租户日配额/并发、对象存储 lifecycle、按量计算节点 |

需要业务方在 1 月前确认的输入：

1. 真实注册用户、DAU、并发对话、日 run 数和 Agent 调用数；
2. 选定云厂商/地域、是否允许计算节点弹性伸缩、对象存储预算；
3. 239 生产使用哪些 138 SSO 账号、API Key/24 小时 SSO Token 的发放与刷新流程、138 来源 IP；
4. 3 月是否接受“单活控制面 + 温备”，还是要求 API active-active（后者会
   要求提前完成状态存储迁移）；
5. 数据保留策略（run 产物/evidence 保留天数、备份保留和 RPO/RTO）。
