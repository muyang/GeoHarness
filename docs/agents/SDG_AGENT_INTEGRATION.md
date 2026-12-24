# Geo-SDG 239 接入与多智能体任务（Rust GeoHarness）

> **2026-12-24 更新：** 239 已支持 CORS 和
> `X-API-Key` + `Authorization: Bearer <短时 SSO Token>` 双凭据。当前主路径是
> Rust GeoHarness 进程内的 `sdg_239` 原生直连，以及 `/api/sdg/*` 工作台能力镜像；
> 见 [`SDG_239_DIRECT_INTEGRATION.md`](SDG_239_DIRECT_INTEGRATION.md)。
> 本文件保留为 2026-12-23 的 sidecar 方案和多智能体任务设计记录；第 2、3.1、4、5、6、7
> 节中的部署、拓扑、配置、安全与“未完成”结论均为 sidecar 时代假设，不能作为当前部署说明。

状态：2026-12-23（历史记录；2026-12-24 主路径见上）
适用：Rust GeoHarness（`rust/` 工作区）；239 Geo-SDG 工作台。  
相关接口说明：`Geo-SDG工作台Agent接口与138接入说明.md`（2026-12-23）。

## 0. 结论

1. **2026-12-24 起，主路径是原生直连。** 239 已启用 CORS 和双凭据认证，GeoHarness
   使用 239 API Key + 138 SSO 短期 Token 直接调用 239，不再依赖 sidecar。
   当前认证、设置页、Agent 和完整能力 API 见
   [`SDG_239_DIRECT_INTEGRATION.md`](SDG_239_DIRECT_INTEGRATION.md)。
2. **本文件保留 2026-12-23 的 239 API Key sidecar 方案。** 它曾部署在 239 主机上，
   从本机 loopback 调用 239，并用 `X-SDG-Integration-Key` 向 138 认证；旧部署仍可
   作为降级方案使用，但不是当前默认部署。
3. **Rust GeoHarness 是 138 侧的后端代理和多智能体控制面。** 它支持
   `/api/agent/chat`、`/api/agent/query`、多节点 Agent 注册与健康检查、
   异步多步骤 Agent 任务、取消/恢复、幂等重放和持久化。
4. **sidecar 方案当时使用可直接调用的 239 接口**：
   `/api/agent/orchestrate`、`/api/agent/query`、`/api/agent/chat`、`/api/kb/ask`、
   `/api/web/answer`。239 的完整浏览器工作台（图表、Explore 会话、工作流卡）
   仍由 239 前端组合，当前统一网关不冒充提供完整工作台 UI。
5. **239 生产部署步骤、GeoMCP/Adapter 备选路线**见
   [`DEPLOY_239_SIDECAR.md`](DEPLOY_239_SIDECAR.md)。240 地球卫星智能体由
   [`SATELLITE_240_INTEGRATION.md`](SATELLITE_240_INTEGRATION.md) 描述。

## 1. 拓扑与信任边界

```mermaid
flowchart LR
    subgraph MainEarth["138 主地球 / GeoHarness 前端"]
        UI["对话框 / 工作台"]
    end

    subgraph GH["Rust GeoHarness 控制面（138 后端）"]
        API["/api/agent/chat<br/>/api/agent/query<br/>/api/agent/tasks"]
        TASK["Agent 任务队列<br/>多节点路由 · 重试 · 取消 · 恢复"]
        TASKSTORE[("agent-tasks.json<br/>独立持久化")]
        AGENTS["Agent 节点注册表<br/>健康检查 · 能力路由 · 故障转移"]
    end

    subgraph SDG["239 主机"]
        GW["gh-sdg-gateway sidecar<br/>API Key · 统一合成"]
        UP["239 Agent HTTP API<br/>127.0.0.1:8093"]
        LLM["239 的 LLM / 空间服务"]
    end

    UI -->|"用户会话 Cookie，或<br/>X-GH-Integration-Key（服务调用）"| API
    API --> TASK
    TASK --> TASKSTORE
    API --> AGENTS
    TASK --> AGENTS
    AGENTS -->|"X-SDG-Integration-Key<br/>仅 138 后端持有"| GW
    GW -->|"loopback，local mode"| UP
    UP --> LLM
```

边界：

- 239 `sdgplat_sso` Cookie 不进入 138 浏览器，也不进入 GeoHarness 的数据库/状态文件。
- 239 gateway 的 API Key 只出现在 138 后端环境变量和 239 gateway 环境变量中。
- GeoHarness 的 `X-GH-Integration-Key` 是另一把服务密钥，用于 138 主地球后端等调用
  GeoHarness；两把密钥分开轮换。

## 2. 239 侧：API Key gateway

代码位置：`rust/crates/gh-sdg-gateway`，二进制名
`geoharness-sdg-gateway`。

### 2.1 为什么放在 239 主机

239 的 SSO 豁免只在请求 Host 为 `127.0.0.1` / `localhost` / `::1` 时生效。
gateway 必须运行在 239 主机，并且上游地址使用 loopback；不要从 138 伪造 Host，
也不要把 239 的 8093 端口开放给浏览器。gateway 只对自己的 API Key 负责，
不依赖用户 SSO Cookie。

### 2.2 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `SDG_INTEGRATION_KEY` | 必填 | 138 → gateway 的 API Key；可逗号分隔多个，便于轮换。至少 16 个字符。 |
| `SDG_UPSTREAM_BASE` | `http://127.0.0.1:8093` | 239 本机 Agent API 基址。 |
| `SDG_GATEWAY_BIND` | `127.0.0.1:8099` | 监听地址；若 138 直接访问，需绑定到 239 的内网地址（或放在只允许 138 的本机反向代理后）。 |
| `SDG_GATEWAY_BUDGET_MS` | `90000` | 单次统一请求的总预算，含 Supervisor 调用。 |
| `SDG_ORCHESTRATE_TIMEOUT_MS` | `15000` | Supervisor `/api/agent/orchestrate` 的超时。 |
| `SDG_HEALTH_TIMEOUT_MS` | `3000` | `/healthz` 探测 239 的超时。 |
| `SDG_UPSTREAM_COOKIE` | 无 | 仅当 gateway 不在 239 主机、确实需要转发一个服务会话 Cookie 时使用。正常部署不要设置。 |
| `RUST_LOG` | `info,gh_sdg_gateway=debug` | 日志级别。 |

最小生产配置：

```dotenv
SDG_INTEGRATION_KEY=<openssl rand -hex 32>
SDG_UPSTREAM_BASE=http://127.0.0.1:8093
SDG_GATEWAY_BIND=192.168.100.239:8099
```

239 网段改造后（文档提示可能变为 `192.168.103.239`），应同步调整 bind 地址，
或改用内网 DNS 名，不要在 138 代码里写死 IP。建议给 239 和 138 配置固定的内网
DNS 名，例如 `sdg239.internal`。

### 2.3 端点

| 方法和路径 | 用途 |
| --- | --- |
| `POST /api/integrations/agent/chat` | 统一 Agent 对话。先调 Supervisor，再按意图调用 query / spatial / knowledge / web，返回 138 可直接展示的结构。 |
| `POST /api/integrations/agent/query` | 强制走简化评估路径（相当于请求 `options.mode = "query"`），适合只取目标/指标得分的调用方。 |
| `GET /healthz` | gateway 健康检查；会探测 239 `/api/llm/status`，239 不可达时返回 503。 |

gateway 的请求字段（与建议的 138/239 契约一致）：

```json
{
  "request_id": "可选；不传则生成",
  "session_id": "138:tenant:user:session",
  "user": {"id": "138-user-id", "display_name": "display"},
  "message": "墨西哥2024年SDG3得分多少？",
  "lang": "zh",
  "context": {"country": "MEX", "goal": "3", "year": 2024},
  "history": [{"role": "user", "content": "..."}],
  "options": {"include_trace": false, "include_cards": true, "mode": "auto"}
}
```

- `/api/integrations/agent/query` 也接受 `question`；gateway 会转成 `message`。
- `options.mode`：`auto`（默认）/`query`/`spatial`/`knowledge`/`web`。
- `history` 自动截取最近 8 条（空间 Agent 为 6 条），并只接受 `user` / `assistant`
  角色；`agent` 会归一为 `assistant`。
- 返回字段：`ok`、`request_id`、`session_id`、`intent`、`route`、`answer`、
  `answer_format`、`cards`、`actions`、`references`、`trace`、`elapsed_ms`、`error`，
  以及 `tool`、`slots`、`sources`、`engine`（有值时）。
- 错误：HTTP 状态码配合 `{"ok":false,"error":{"code":"...","message":"..."}}`。
  常见 code：`UNAUTHORIZED`、`INVALID_REQUEST`、`RATE_LIMITED`、`AGENT_TIMEOUT`、
  `UPSTREAM_UNAVAILABLE`。

### 2.4 239 上游映射

| 意图 | 上游调用 | 说明 |
| --- | --- | --- |
| `spatial` | `POST /api/agent/chat` | 使用 `message`，自动把 `context.country` / Supervisor 解析出的国家中文名映射为 `iso`（六国 ISO3），补 `year`，保留 `threshold`。 |
| `evaluate` / `explain` | `POST /api/agent/query` | 使用 `question`；从 Supervisor 的槽位补齐 `country`、`goal`、`codes`、`year`。 |
| `knowledge` | `POST /api/kb/ask`，失败时 `POST /api/web/answer` | `/api/agent/query` 的 `kb.search` 只给占位符，不直接当最终答案。 |
| `chat` / `clarify` / `map` | 若 Supervisor 有 `reply` 则直接用；否则 `POST /api/web/answer` | `orchestrate.reply` 为空时不拿空字符串当回答。 |
| 未知 / Supervisor 失败 | `POST /api/agent/query`；MGCI 类问题转 `/api/agent/chat` | 保证简单评估在 Supervisor 不可用时仍可用。 |

gateway 使用的 239 接口路径和字段全部按文档约定：
`/api/agent/query` 和 `/api/agent/orchestrate` 用 `question`，`/api/agent/chat` 用
`message`，`/api/web/answer` 用 `question`。

### 2.5 部署

编译：

```bash
cd rust
cargo build --release -p gh-sdg-gateway
```

参考 systemd 单元：`deploy/sdg-gateway.service`；环境变量文件：
`deploy/sdg-gateway.env.example`。

部署检查：

```bash
curl -fsS http://192.168.100.239:8099/healthz
# 或者，如果通过本机 Nginx 暴露：
# curl -fsS http://127.0.0.1:8099/healthz
```

网络控制是必需项：gateway 虽已要求 API Key，仍应在 239 防火墙上只允许 138 后端
主机访问 gateway 端口。不要把 gateway 绑定到公网接口。

## 3. 138 侧：GeoHarness Agent 接入

### 3.1 Agent 节点配置

用 `GH_AGENT_NODES` 配置多个 Agent 节点（JSON 数组）。例如：

```bash
GH_AGENT_NODES='[
  {
    "id": "sdg-239",
    "name": "Geo-SDG 239",
    "kind": "sdg_gateway",
    "url": "http://192.168.100.239:8099",
    "capabilities": ["sdg.evaluate", "sdg.spatial", "sdg.knowledge", "sdg.web"],
    "apiKeyEnv": "GH_SDG_239_KEY",
    "timeoutMs": 120000,
    "maxConcurrency": 4,
    "region": "cn-east"
  },
  {
    "id": "sdg-239-b",
    "name": "Geo-SDG 239 backup",
    "kind": "sdg_gateway",
    "url": "http://192.168.100.239:8100",
    "capabilities": ["sdg.evaluate", "sdg.spatial", "sdg.knowledge", "sdg.web"],
    "apiKeyEnv": "GH_SDG_239B_KEY",
    "maxConcurrency": 4,
    "region": "cn-east"
  }
]'
GH_SDG_239_KEY=<gateway API key>
GH_SDG_239B_KEY=<second gateway API key>
```

也可以只用单节点便利变量：

```bash
GH_SDG_GATEWAY_URL=http://192.168.100.239:8099
GH_SDG_GATEWAY_KEY=<gateway API key>
```

字段说明：

- `url` 是 gateway 基址；默认 chat 路径为 `/api/integrations/agent/chat`
  （可用 `chatPath` 覆盖）。健康检查路径默认 `/healthz`（`healthPath`）。
- `capabilities` 不区分大小写。没有提供时，`sdg_gateway` 默认拥有
  `agent.chat`、`sdg.chat`、`sdg.evaluate`、`sdg.spatial`、`sdg.knowledge`、`sdg.web`。
- `apiKeyEnv` 是更推荐的写法；也可以直接写 `apiKey`，但不要把密钥提交到代码库。
- `enabled` 可临时禁用节点；`timeoutMs` 默认 120000；`maxConcurrency` 是节点容量元数据。
- 健康：节点健康循环默认每 30 秒探测一次，可用 `GH_AGENT_HEALTH_INTERVAL_S=0`
  关闭（不推荐）；`GET /api/agents` 返回缓存，`POST /api/agents/{id}/check` 强制探测。

#### 设置页配置（推荐日常使用）

管理员可以在 **Settings → Network**（`http://127.0.0.1:8188/#/network`）的
“Geo-SDG 评价系统（239）”卡片中直接编辑网关地址和 Integration Key，不必修改进程
环境变量；保存后立即生效，无需重启：

- 节点 id 固定为 `sdg-239`，kind 固定为 `sdg_gateway`；
- 设置页配置保存在状态文件同目录的 `agent-slots.json`（仅 URL 等非密钥字段，
  不触发 229 MB 主状态的写入）；
- Integration Key 写入 `~/.config/geoharness/agent-node-credentials.json`（目录取
  `GH_SECRETS_DIR`；文件权限 0600），API 只返回是否已配置，不返回密钥；
- 环境变量中同 id 的节点会被设置页配置覆盖；点击“移除设置页配置”会删除该覆盖
  和保存的密钥，回退到环境变量节点（若存在）；
- 卡片显示当前来源（设置页/环境变量）、URL、最近一次健康探测和密钥是否已配置。

HTTP 接口：

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/api/agent/config/sdg` | signed-in user | URL、来源、key 是否配置、health |
| PUT | `/api/agent/config/sdg` | admin | `{url, apiKey?}`；`apiKey` 留空则保留当前值 |
| DELETE | `/api/agent/config/sdg` | admin | 移除设置页覆盖与保存的密钥 |

如果环境变量使用其他节点 id，它们仍是独立的 `sdg_gateway` 节点；设置页卡片只管理
固定的 `sdg-239` 槽位。需要多个 239 节点时继续用 `GH_AGENT_NODES`。

### 3.2 认证

GeoHarness 的 Agent API 接受两种调用者：

1. 普通 GeoHarness 用户 Cookie（`gh_session`），身份来自现有登录；
2. 后端服务密钥：`X-GH-Integration-Key`，值来自 `GH_AGENT_INTEGRATION_KEY`。

服务调用可以在请求体放 `user: {id, display_name}`，传入 239 的会话命名空间和审计
记录。**这个服务密钥只能放在 138 后端，不能下发给浏览器。**

浏览器请继续调用同一 138 域名下的 GeoHarness API；不要从浏览器跨域直连 239。

### 3.3 API

#### `POST /api/agent/chat`

统一 Agent 对话。请求字段与 gateway 一致，另有可选路由字段：

- `agent`: 节点 id；显式指定时不自动故障转移。
- `capability`: 例如 `sdg.evaluate`、`sdg.spatial`、`sdg.knowledge`；会映射为 gateway
  的 `options.mode`（如 `query` / `spatial` / `knowledge`），并参与节点选择。
- `region`: 只选该区域的节点。

`request_id` 如未提供会自动生成；`session_id` 会按调用者命名空间隔离后传给 239：
`gh:user:<GeoHarness userId>:<session_id>`，服务调用为
`gh:svc:<user.id>:<session_id>`。响应返回调用方原始 `session_id`。

#### `POST /api/agent/query`

与 `/api/agent/chat` 请求/响应相同，但强制 `options.mode = "query"`。

#### `GET /api/agents`

需要认证（用户 Cookie 或服务密钥）。返回节点配置、capability、`keyConfigured`
和最近健康状态；不返回密钥值。

#### `POST /api/agents/{id}/check`

立即探测一个 Agent 节点并刷新健康缓存。

#### `POST /api/agent/tasks`

创建异步多智能体任务，返回 202。请求体：

```json
{
  "goal": "Evaluate SDG 3 and explain it",
  "request_id": "task-request-1",
  "session_id": "browser-session",
  "lang": "zh",
  "context": {},
  "history": [],
  "options": {"include_trace": true},
  "steps": [
    {
      "id": "eval",
      "title": "Evaluate SDG 3",
      "capability": "sdg.evaluate",
      "request": {"message": "Evaluate SDG 3"}
    },
    {
      "id": "explain",
      "capability": "sdg.knowledge",
      "depends_on": ["eval"],
      "request": {"message": "Explain: {{steps.eval.answer}}"}
    },
    {
      "id": "final",
      "capability": "sdg.knowledge",
      "depends_on": ["explain"],
      "final": true,
      "request": {"message": "Final: {{steps.explain.answer}}"}
    }
  ]
}
```

约束与行为：

- 没有 `steps` 时，用 `message` / `question` / `goal` 建一个 `main` 步骤。
- 最多 10 步；步骤 id 只允许 ASCII 字母、数字、`-`、`_`，最长 40 字符。
- 步骤可以用 `request` 对象，也可以直接写 `message` 等字段；顶层
  `context` / `history` / `options` / `lang` 会作为步骤默认值合并（步骤自身优先）。
- 顶层 `agent` / `capability` / `region` 会作为步骤默认目标；步骤可覆盖。
- `depends_on`（也接受 `dependsOn`）声明依赖；后端拒绝未知依赖、自依赖和环。
- `final: true` 的步骤结果作为最终结果；最多一个步骤标记 `final`。没有 `final`
  时，多步结果按步骤顺序用 Markdown 小节合并，保留 cards/actions/references/trace。
- `{{steps.<id>.<path>}}` 在运行时用已完成步骤的结果替换；路径支持嵌套对象和数组下标，
  如 `{{steps.eval.answer}}`、`{{steps.eval.cards.0.title}}`。引用的步骤必须已完成，
  建议同时声明 `depends_on`。
- 相同 `request_id`、相同 owner/actor 的重放返回已有任务（200，`idempotent: true`），
  不会重复执行。生成或省略的 `request_id` 不做幂等匹配。
- 非 `succeeded` 的步骤在取消或失败后可由 `resume` 继续；已成功步骤保留。

任务状态：`queued` → `running` → `succeeded` / `failed` / `cancelled`；
服务重启会把活动任务标记为 `interrupted`，等待人工/调用方 `resume`。

#### 任务查询/控制

| 方法和路径 | 说明 |
| --- | --- |
| `GET /api/agent/tasks?limit=50&status=failed` | 当前调用者可看到的任务摘要；不返回每步完整结果。 |
| `GET /api/agent/tasks/{id}` | 完整任务，含每步请求、状态、节点、结果。 |
| `POST /api/agent/tasks/{id}/cancel` | 协作式取消；202 表示已发出取消，轮询任务状态到 `cancelled`。 |
| `POST /api/agent/tasks/{id}/resume` | 继续未完成步骤；活动任务和已成功任务返回 409。 |

可见性：

- 普通用户只能看到自己的任务；管理员能看到全部；
- 服务密钥创建的任务 owner 为 `svc`，同一服务密钥可以读取全部服务任务。当前实现
  只有一把集成密钥，如果需要多租户隔离，应改为按租户发放独立密钥/账号。

### 3.4 节点路由与故障转移

- 候选节点顺序：健康 → 未知 → 已知不健康；同组内按配置顺序轮转。显式 `agent`
  节点优先且不轮转。
- 自动选择时最多尝试 2 个候选节点；只有可重试错误才换下一个（连接错误、
  HTTP 408/429/5xx、超时，或统一响应中明确为上游不可用）。显式节点只尝试一次。
- 节点超时默认 120000 ms；同步 `chat` 的总预算默认 130000 ms
  （`GH_AGENT_CHAT_DEADLINE_MS`）；异步任务单步总预算默认 240000 ms
  （`GH_AGENT_STEP_DEADLINE_MS`）。
- 节点返回的 401/403 在同步对话中会归一为 `502 / UPSTREAM_UNAVAILABLE`，避免让
  调用方误以为自己的 GeoHarness 会话失效。

### 3.5 存储和并发

- `GH_AGENT_TASKS_FILE` 默认是状态文件同目录下的 `agent-tasks.json`。
  **任务状态不写进 `store.json`**，避免每步任务进度都重写整个主状态文件。
- `GH_AGENT_TASK_CONCURRENCY`（默认 4）：同时执行的 Agent 任务数上限。
- `GH_AGENT_TASK_QUEUE_LIMIT`（默认 100）：活动任务总数上限；超过返回 429。
- `GH_AGENT_TASKS_KEEP`（默认 200）：保留的任务记录数（优先淘汰已完成任务）。
- 任务文件是原子替换写入，权限 0600；写入和读取都按 store 路径隔离，适合同一
  进程内的多套测试/部署。

### 3.6 启动卡片导入与健康探测

历史启动过程中，peer 卡片导入会在每次导入结束时无条件重写整个主状态文件；
828 张卡片导入因此可能阻塞数分钟，且 `/api/health` 也要等主状态锁。现在：

- `merge_cards` 与 live import 都会先比较卡片内容，**只有卡片真的新增/变化才保存**；
  已存在且内容一致的 peer 目录不再产生 229 MB 的主状态写入；
- 启动导入仍然是后台任务，网络获取和转换不阻塞 API 监听；
- `SharedState` 另外维护 `(users, cards, llm_available)` 的 liveness 快照；
  `/api/health` 使用这个快照，即使导入或一次大保存在占用主状态锁，也能立即返回；
- 初始状态加载本身仍要读取主状态文件；把 run evidence 从 `store.json` 外置仍是
  `MARCH_2027_DEPLOYMENT.md` 中的 P0，本次没有改变那一项。

回归测试见：
`node::tests::an_unchanged_catalogue_does_not_rewrite_the_state_file` 与
`tests/http.rs::health_answers_while_the_state_lock_is_held`。

## 4. 推荐请求链路

```text
138 用户
  → 138 浏览器（GeoHarness 前端 / 主地球同源页面）
  → Rust GeoHarness POST /api/agent/chat（用户 Cookie）
  → Agent 节点选择
  → 239 sidecar POST /api/integrations/agent/chat（X-SDG-Integration-Key）
  → 239 /api/agent/orchestrate → /api/agent/query 或 /api/agent/chat / kb / web
  → 统一 answer / cards / actions / references
  → 返回 138
```

138 主地球如果由另一个后端进程调用 GeoHarness，可以使用
`X-GH-Integration-Key`，不要用 138 用户的 239 Cookie。

## 5. 安全清单

- [ ] 239 gateway 只监听内网接口；防火墙只允许 138 后端主机。
- [ ] `SDG_INTEGRATION_KEY` 与 `GH_AGENT_INTEGRATION_KEY` 是两把独立随机密钥，
      分别存放在 138 和 239 的环境文件中，权限 0600，不进版本库。
- [ ] 不在浏览器、日志、任务记录或错误消息中输出密钥或 239 Cookie。
- [ ] gateway 上游保持 loopback；不设置 `SDG_UPSTREAM_COOKIE`，除非确实有受控迁移场景。
- [ ] Nginx 对浏览器提供 TLS；GeoHarness 内部域名与 239 内部域名不要暴露公网。
- [ ] 记录 `X-Request-ID`/`request_id`、调用方、耗时、错误；本实现按 request_id 记录
      gateway 日志，GeoHarness 记录 Agent 调用日志。
- [ ] 对 138→GeoHarness 和 GeoHarness→239 分别做访问审计和密钥轮换演练。

## 6. 验证

本仓库已通过的自动化测试：

```bash
cd rust
cargo test -p gh-sdg-gateway
cargo test -p gh-api --test agents
cargo test --workspace
```

2026-12-23 的最终运行：工作区 401 项通过、0 失败。

覆盖内容包括：

- gateway 需要 API Key；`/healthz` 公开；
- Supervisor → query 的评估流程、`question`/`message` 字段转换、ISO 国家码补全；
- Supervisor → spatial 的字段和上下文转换；actions/trace 传递；
- knowledge KB 与 web 回退、Supervisor 失败时的 query 回退、超时；
- GeoHarness 用户 Cookie/服务密钥认证、Agent 节点健康探测；
- 多节点、按 capability 的步骤路由、`depends_on`、答案模板、最终步骤、幂等重放；
- 任务取消、节点恢复后恢复、重启后 `interrupted` 状态。
- 设置页 `/api/agent/config/sdg` 的管理员权限、密钥只写不读、密钥外置与
  `store.json` 不保存密钥、环境变量节点的覆盖/回退。

**尚未完成的真实联调**：239 上尚未部署这个 gateway，且没有可用的 239 服务
SSO/API Key 测试凭据；以上测试用本机 mock 的 239 协议服务验证。正式上线前需在
239 部署 gateway，并由双方完成一次带真实网络/密钥的端到端验收。

## 7. 当前边界与下一步

当前实现覆盖了文档中“138 后端代理”和“239 API Key gateway”的最小可信链路，
但仍不等于 239 的完整工作台 Agent：

- 239 的 `/api/eval/score`、`/api/eval/summary`、`/api/analysis/run`、
  `/api/vendor/eval-charts`、`/api/spatial/render` 尚未在 gateway 中组合；当前输出
  以 query 的 rows/summary、KB/web 答案和 spatial reply/actions 为主。
- 239 的完整图表、Explore 会话和工作流卡仍由 239 前端生成；如 138 需要同样丰富
  的卡片，需要 239 团队扩展 `/api/integrations/agent/chat` 的 `cards` 契约。
- 统一网关的返回字段（`answer`/`cards`/`actions`/`error`）与 239 原生的
  `/api/agent/query`（`rows`/`summary`/`tool`）和 `/api/agent/chat`（`reply`/
  `actions`/`trace`）不同。如果 138 继续复用直接按 239 原生 JSON 写的前端代码，
  需要做字段适配；本实现没有提供“原样透传 239 JSON”的兼容端点。
- 本实现没有实现 138 后端持有用户 239 `sdgplat_sso` Cookie 的直连模式：
  这会把用户级 239 登录态带入另一个后端，安全边界不清晰。3 月建议先部署
  239 sidecar；如果 sidecar 无法部署，需要 239 提供 API Key/服务身份或另行
  设计受控的 SSO 服务换取流程。
- GeoHarness 自己的规划/执行管线（GeoCard 计划、GeoNode 运行）还没有注册成同协议
  的本地 Agent；当前多智能体步骤面向 239 Agent 以及未来同协议的 HTTP Agent。
- 需要真实 239 的联调窗口、合法 API Key、239 网段白名单和压测数据，以确认
  Supervisor/LLM 的吞吐上限。
