# 240 地球卫星观测智能体接入（GeoHarness Agent Adapter）

状态：2026-12-23  
上游文档：<http://192.168.100.240:5173/api/v1/agent/external/docs>  
OpenAPI：<http://192.168.100.240:5173/api/v1/agent/external/openapi.json>

## 1. 结论

240 的卫星智能体已经提供面向外部智能体的 HTTP 接口。与 239 不同，240 接口不需要
`sat_session` Cookie，也不要求客户端在站点内运行；它使用：

- `X-External-App-Key`：240 分配给外部调用方的应用密钥；
- `Authorization: Bearer <SSO business token>`：统一认证中心颁发的当前用户业务 Token。

工作台 chatbox 的能力节点路由见
[`WORKBENCH_CAPABILITY_ROUTING.md`](WORKBENCH_CAPABILITY_ROUTING.md)：明确输入
“查询2026年7月15日的高分卫星影像”这类请求时，会在 `/api/tasks/parse` 的本地解析
之前调用已配置的 240 能力节点，并投影影像检索结果到对话。

因此本次选择 **Adapter**，而不是再部署一层 sidecar：

- Rust GeoHarness 的 Agent 节点新增 `kind: "satellite_external"`；
- 节点直接调用 240 的 `POST /api/v1/agent/external/chat`；
- 把 240 的请求/响应转换为 GeoHarness 的统一 Agent 契约；
- 同一个节点可以进入 `/api/agent/tasks` 的多步骤任务，和其他 Agent 通过
  `depends_on` / `{{steps.<id>.answer}}` 串接。

没有使用 GeoMCP 接入 240，是因为 240 提供的是自由对话型智能体，而不是带稳定输入/输出
端口的 GeoCard 算子。GeoMCP 更合适把 240 进一步封装成
`satellite.search` / `satellite.pass` 等有类型的 GeoCard；如果后续要把卫星检索作为
GeoCard planner 的自动步骤，可以在此基础上再加 GeoMCP facade。当前统一 Agent
Adapter 已能让它参与多智能体复杂任务。

## 2. 当前实现

核心代码：`rust/crates/gh-api/src/agents.rs`。

### 2.1 请求映射

GeoHarness 向节点发送的统一请求使用 `message`、`context`、`options`、`session_id`；
240 Adapter 只向 240 发送它声明的字段：

| 240 字段 | 来源 / 规则 |
| --- | --- |
| `content` | GeoHarness `message`，必填 |
| `conversationId` | 该 GeoHarness `session_id` 已经建立的 240 会话；或调用方显式 `context.conversationId` |
| `requestId` | GeoHarness 的 `request_id`，仅在符合 240 的字符/长度约束时发送 |
| `agentId` | 新会话时的 `context.agentId`，否则使用节点 `upstreamAgent`（240 文档示例为 `satellite`；也可为 `enso`） |
| `modelName` | `context.modelName` 或 `options.model` |
| `locale` | `context.locale` 或 `lang`；支持 zh-CN / en / es |
| `aoi` | `context.aoi` 或顶层 `aoi`（GeoJSON 对象） |
| `bbox` | `context.bbox` 或顶层 `bbox` |
| `context` | GeoHarness `context` 的其余字段透传；已知字段会被剥离 |

`options`、`message`、`session_id`、节点选择字段等不会发送到 240；240 的接口声明
`additionalProperties: false`，所以这种过滤是必需的。

### 2.2 响应映射

240 成功返回 `conversationId`、`requestId`、`runtime`、`status`、`answer`、
`interrupted`、`humanInput`、`recommendation`、`passes`、`toolCalls`、`user`。
GeoHarness 返回/保存：

- 统一字段：`ok`、`answer`、`answer_format=markdown`、`request_id`、`session_id`；
- 240 保留字段：`conversation_id` / `conversationId`、`runtime`、`status`、
  `interrupted`、`humanInput`、`recommendation`、`passes`、`toolCalls`；
- 统一工具记录：`trace` = 240 `toolCalls`；
- 卡片：
  - `type: "satellite_recommendation"`，`data` 为 240 recommendation；
  - `type: "satellite_passes"`，`items` 为 passes 列表；
- `intent: "satellite"`、`route: "satellite"`。

240 返回 `status=interrupted` 时 `ok=true`，并保留 `interrupted=true` 和 `humanInput`；
`status=error/timeout` 时生成统一 `error`（`UPSTREAM_UNAVAILABLE` / `AGENT_TIMEOUT`），
HTTP 200 的业务失败会归一成 GeoHarness 502，以便任务重试/失败转移。
240 的 `{"detail": {...}}` 错误会转成统一 `{ok:false,error:{code,message}}`。

240 的 SSO 用户信息不写进 GeoHarness 状态或任务结果；多用户/服务账号和权限问题由调用方
自行管理。当前实现不持久化 `conversationId`。

### 2.3 多轮会话

- GeoHarness 调用方仍使用自己的 `session_id`；
- Adapter 在进程内维护
  `(node id, GeoHarness session id) -> 240 conversationId` 的映射；
- 下一轮同一个节点、同一个 session 会带上 240 的 `conversationId`；
- 重启 GeoHarness 后映射丢失，下一轮创建新的 240 会话。这避免把外部会话标识写入
  主状态文件；
- 如调用方想显式续接，传 `context.conversationId`（或 `context.conversation_id`）即可。
  任务里的 `session_id` 同样会在步骤间保持该映射。

映射上限为 8192 条；达到上限时清空（可替换为更细的 LRU，当前不是瓶颈）。

### 2.4 认证与健康

- App Key 通过节点 `apiKeyEnv`（推荐）或 `apiKey` 配置；
- SSO Token 通过 `bearerTokenEnv` 或 `bearerTokenFile` 配置；
- 推荐把短时 Token 写到 mode 0600 的文件，由受信刷新任务更新，GeoHarness 每次调用
  重新读取，不需要重启；
- 缺少 app key 或 bearer token 时，实际调用返回
  `503 UPSTREAM_UNAVAILABLE`，不会发出请求；
- `/api/agents` 只返回 `keyConfigured` / `bearerConfigured` 布尔值，不返回密钥；
- 默认健康路径是 240 的公开 OpenAPI
  `/api/v1/agent/external/openapi.json`，它能验证服务可达，但**不验证 Token 是否有效**；
  第一次聊天才真正验证认证。

## 3. GeoHarness 配置示例

```json
{
  "id": "sat-240",
  "name": "地球卫星观测智能体 240",
  "kind": "satellite_external",
  "url": "http://192.168.100.240:5173",
  "apiKeyEnv": "GH_SAT_APP_KEY",
  "bearerTokenEnv": "GH_SAT_SSO_TOKEN",
  "upstreamAgent": "satellite",
  "capabilities": ["satellite.chat"],
  "timeoutMs": 180000,
  "maxConcurrency": 2,
  "region": "cn-east",
  "tags": ["satellite", "remote-sensing"]
}
```

`GH_SAT_SSO_TOKEN` 也可以改用 `"bearerTokenFile": "/run/geoharness/sat-sso-token"`。
敏感值请放环境文件/受限文件，不要提交到仓库，也不要写进 `apiKey`/`bearerToken`
这类明文配置字段。

多个节点用 `GH_AGENT_NODES` 的 JSON 数组同时配置。例如在 `deploy/geoharness.env.example`
中已有 239 节点示例，把本对象加入同一数组即可。GeoHarness 服务侧还需要：

```bash
GH_SAT_APP_KEY=...
GH_SAT_SSO_TOKEN=...   # 或使用 bearerTokenFile
```

如果同时要 ENSO 智能体，复制该节点并把 `id`、`upstreamAgent`
（例如 `enso`）和 `capabilities`（例如 `["satellite.enso"]`）区分开。

### 3.1 设置页配置（推荐日常使用）

管理员可以在 **Settings → Network**（`http://127.0.0.1:8188/#/network`）的
“地球卫星观测服务系统（240）”卡片中直接编辑：

- 服务地址（240 的外部 Agent API 基址）；
- `agentId`（默认 `satellite`；ENSO 可填 `enso`）；
- `X-External-App-Key`；
- 统一认证 SSO Bearer Token。

保存后立即生效，无需重启。节点 id 固定为 `sat-240`，kind 为
`satellite_external`；设置页配置保存在状态文件同目录的 `agent-slots.json`，
应用密钥和 Token 写入 `~/.config/geoharness/agent-node-credentials.json`
（目录取 `GH_SECRETS_DIR`，权限 0600）。API 只返回
`apiKeyConfigured` / `bearerTokenConfigured`，不会返回密钥或 Token。

同一张卡片只管理一个 `sat-240` 节点（一个 `agentId`）。如果同时要 `satellite`
和 `enso` 两个独立节点，继续用 `GH_AGENT_NODES` 配置两个不同 id 的节点；设置页
覆盖同 id 的环境变量节点，点击“移除设置页配置”会回退到环境变量节点（若存在）。
凭证输入留空表示保留当前已配置的值，因此可以只改 URL 或 agentId 而不重新输入密钥。

HTTP 接口：

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/api/agent/config/satellite` | signed-in user | URL、agentId、来源、凭证标志和 health |
| PUT | `/api/agent/config/satellite` | admin | `{url, agentId?, apiKey?, bearerToken?}` |
| DELETE | `/api/agent/config/satellite` | admin | 移除设置页覆盖与保存的凭证 |

## 4. 调用示例

### 4.1 同步聊天

```bash
curl -sS -b geoharness_session=... \
  -H 'content-type: application/json' \
  -d '{
    "message": "请查找该区域近 7 天云量低于 20% 的哨兵二号影像",
    "session_id": "sat-demo-1",
    "context": {
      "agentId": "satellite",
      "bbox": [116.2, 39.8, 116.6, 40.1],
      "aoi": {
        "type": "Polygon",
        "coordinates": [[[116.2,39.8],[116.6,39.8],[116.6,40.1],[116.2,40.1],[116.2,39.8]]]
      },
      "locale": "zh-CN"
    }
  }' \
  http://127.0.0.1:8787/api/agent/chat
```

返回会包含 `answer`、`session_id`、`conversationId`、`cards`、`trace`、`status`、
`recommendation`、`passes` 等字段。

### 4.2 作为复杂任务的一步

```json
{
  "goal": "找近期低云影像，再评估洪水暴露",
  "session_id": "sat-sdg-task-1",
  "steps": [
    {
      "id": "find",
      "capability": "satellite.chat",
      "request": {
        "message": "查找该 AOI 近期低云 Sentinel-2 影像",
        "context": { "bbox": [116.2, 39.8, 116.6, 40.1] }
      }
    },
    {
      "id": "evaluate",
      "capability": "sdg.evaluate",
      "depends_on": ["find"],
      "request": { "message": "根据下面影像结果评估暴露: {{steps.find.answer}}" }
    }
  ]
}
```

这个模式已在 Rust 测试中用 mock 240 与 mock SDG 验证：卫星步骤的
`satellite_recommendation` 卡片和 `trace` 会进入任务结果；后续步骤能获取
`{{steps.find.answer}}`；240 的 `conversationId` 在同一任务完成后仍可由同一
`session_id` 续接。

## 5. 真实 240 联调的前置条件

当前没有真实的 240 `X-External-App-Key` 和可用 SSO business token，因此
**尚未对真实 240 发出过成功请求**；上面的测试全部使用本地 mock 240，验证 HTTP
路径、请求/响应转换、认证头、会话续接和多步骤任务。

上线前需要 240 侧提供：

1. 240 上已配置的 `SAT_EXTERNAL_AGENT_API_KEYS` 对应客户端密钥；
2. 一个可用于 GeoHarness 的 SSO business token，以及它的刷新/轮换方式；
3. 该 SSO 用户对 240 卫星/ENSO 智能体的访问权限；
4. 如需代表多个最终用户，必须明确是给 GeoHarness 一个服务账号 Token，还是让
   138 侧传入每个用户的 Token（当前 Adapter 只支持环境/文件级 Token，不接收
   每用户 Token，避免把用户凭证持久化进任务）。

推荐先使用专用服务账号的短期 Token，由 138 上的刷新任务写入 0600 文件；
GeoHarness 启动时配置 `bearerTokenFile`。如果 240 只允许用户级 Token，不能用一个
共享 Token 代表所有用户，需要补充“按请求传 Token”的上游接入流程，再上线多用户场景。

## 6. 测试

```bash
cd rust
cargo test -p gh-api --test agents \
  the_satellite_240_adapter_maps_credentials_context_and_conversations
cargo test -p gh-api --test agents \
  a_satellite_step_can_feed_a_later_sdg_step_in_a_complex_task
```

测试覆盖：

- X-External-App-Key 和 `Authorization: Bearer` 两个认证头；
- 240 `additionalProperties: false` 请求的字段转换；
- `agentId`/`aoi`/`bbox`/`locale`/`context` 映射；
- 同一 GeoHarness session 续接 240 conversation；
- 240 recommendation/passes/toolCalls 到统一 cards/trace；
- 卫星步骤与 SDG 步骤在异步任务中的依赖和答案传递；
- 设置页 `/api/agent/config/satellite` 的两个凭证写入、只返回配置标志、凭证
  不进入主状态文件；
- 从设置页读取卫星配置后，两个认证头实际出现在上游 mock 请求中。

## 7. 限制与下一步

- 240 只接入了同步 `/chat`；`/chat/stream` SSE 和
  `/conversations/{id}` 读取目前在 GeoHarness 中未暴露；
- 不持久化 240 conversationId 映射，重启后旧会话不会被自动续接；
- 当前不把 240 智能体注册成 GeoMCP GeoNode/GeoCard。若需要它进入 GeoCard
  planner 的自动算子选择，下一步要定义输入/输出端口和卡片契约；
- 240 的 4 MB 响应上限适用于 GeoHarness 的统一 Agent 读取上限；大的
  recommendation 可能需要在后续实现中单独放宽或转存；
- 真实 Token/权限验收和 240 的并发/限流容量仍需上线前联调确认。
