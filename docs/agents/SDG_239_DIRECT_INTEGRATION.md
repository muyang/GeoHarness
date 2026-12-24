# Geo-SDG 239 原生直连与完整能力调用（Rust GeoHarness）

状态：2026-12-24

适用：Rust GeoHarness（`rust/` 工作区）；239 Geo-SDG 平台。

认证依据：`Geo-SDG-138-SSO跨域调用实测与认证说明.md`（2026-12-24）。

旧接口总览：`Geo-SDG工作台Agent接口与138接入说明.md`（2026-12-23）。

## 0. 结论

1. **239 现在支持跨域和“双凭据”机机认证**：每次请求带
   `X-API-Key: <239 Agent API Key>` 和
   `Authorization: Bearer <239 SSO 短期 Token>`。两个凭据缺一不可；138 SSO Token
   当前 TTL 为 86400 秒（24 小时），由 138 单点登录 + 239 授权弹窗签发。
2. **GeoHarness 不再要求部署 239 sidecar。** Rust 服务内的 `sdg_239` Agent 适配器
   直接调用 239，并把原有 Supervisor/evaluation/spatial/knowledge/web 组合逻辑
   内嵌运行。`gh-sdg-gateway` 保留为旧部署的 sidecar 选项，不再是主路径。
3. **Settings → Network 配置卡直接管理 239 凭据。** 管理员可填写 API Key，点击
   “通过 SSO138 获取 Token”打开 239 授权弹窗，并由弹窗回传 Token；Token 有效期、
   授权 138 账号和配置来源显示在卡片上。凭据只写不读，保存在服务器 0600 文件中。
4. **工作台底层 API 已按 239 路径镜像到 `/api/sdg/*`**，覆盖 Agent、评估、分析、
   图表、空间、知识库、兼容数据、用户记忆和报告能力。`GET /api/sdg/capabilities`
   返回可调用清单。调用者仍需通过 GeoHarness 用户 Cookie 或
   `X-GH-Integration-Key` 认证。
5. 239 浏览器工作台的富交互图表、Explore 会话、工作流卡仍由 239 前端组装；
   GeoHarness 暴露的是其底层数据和图表 option，不冒充重建整套 239 工作台 UI。

工作台 chatbox 的能力节点路由见
[`WORKBENCH_CAPABILITY_ROUTING.md`](WORKBENCH_CAPABILITY_ROUTING.md)：明确输入
“墨西哥2024年SDG3得分多少？”这类 SDG 评价请求时，会在 `/api/tasks/parse` 的
本地解析之前调用已配置的 239 能力节点。

## 1. 认证与配置

### 1.1 凭据

| 凭据 | 来源 | 用途 | 生命周期 |
| --- | --- | --- | --- |
| 239 Agent API Key | 239 管理配置 | 请求头 `X-API-Key` | 长期，轮换前有效 |
| 239 SSO Bearer Token | 138 SSO 登录后，经 239 `/agent-sso-token.html` 弹窗回传 | 请求头 `Authorization: Bearer ...` | 当前 86400 秒（24 小时） |
| GeoHarness 用户 Cookie / `X-GH-Integration-Key` | GeoHarness 自身登录/部署配置 | 调用 GeoHarness `/api/agent/*`、`/api/sdg/*` | GeoHarness 自己的会话策略 |

Token 与 138 用户绑定；当前按“管理员统一授权”的模式保存，所有 GeoHarness 调用
都使用该授权身份。`user-memory`、`reports.generated` 和 `auth.status` 只允许
GeoHarness 管理员或服务密钥访问，避免普通 GeoHarness 用户读取该 138 账号的个人数据。
如需按 GeoHarness 用户隔离，需要后续为每个用户分别保存 239 SSO Token。

### 1.2 设置页操作

**Settings → Network**（`/#/network`）的“Geo-SDG 评价系统（239）”卡片：

- `服务地址`：239 平台基址，默认 `http://192.168.100.239:8093`；
- `239 Agent API Key`：写入 `X-API-Key`；
- `239 SSO Token`：可直接手工粘贴，也可点击“通过 SSO138 获取 Token”；
- 点击 “通过 SSO138 获取 Token” 会打开
  `{239}/agent-sso-token.html?origin={GeoHarness origin}`。在弹窗中完成 138 SSO
  登录后，239 通过 `postMessage` 回传 `sdg:agent-sso-token`；GeoHarness 校验事件
  origin 和弹窗窗口后填入表单。管理员点击“保存接入配置”后才会写入服务器。
- 卡片展示 API Key/SSO Token 是否已配置、Token 有效期、授权 138 身份、配置来源
  （设置页/环境变量）、节点健康状态和“重新检查”。
- 留空凭据表示保留当前值；重新授权会刷新 Token 和有效期。

存储位置：

- 非密钥配置写入状态文件旁的 `agent-slots.json`（0600），不触发 229 MB 主状态写入；
- API Key、Token 及失效时间/授权账号写入
  `~/.config/geoharness/agent-node-credentials.json`（或 `GH_SECRETS_DIR` 指定目录，
  0600）；
- 两个文件都不返回密钥本身；`GET /api/agent/config/sdg` 只返回 `apiKeyConfigured`、
  `bearerTokenConfigured` 和 `bearerTokenExpiresAt` 等标志。

设置页槽位固定为节点 `sdg-239`、kind `sdg_239`。保存的同 id 配置会覆盖
`GH_AGENT_NODES` 中的环境变量节点；移除设置页配置后回退到环境变量节点。

从 2026-12-23 的 sidecar 设置页配置升级时，管理员需要在卡片中重新保存 239 直连
地址（`...:8093`）、239 Agent API Key 并获取 SSO Token；旧的 `sdg_gateway`
环境变量节点本身仍可保留和单独使用。

### 1.3 Token 获取与刷新

- 打开弹窗时，如果浏览器已有 239 SSO 会话，可直接重新签发；否则先经过
  `http://192.168.100.138` 的 138 SSO 登录。
- Token 到期后无需重启 GeoHarness；在设置页重新获取并保存即可。正在运行的请求
  若收到 239 的 401/403，会变成明确的 `SDG_AUTH_REQUIRED` 错误；设置页健康探测
  也会失败。
- 前端不会把 Token 写进 URL 或日志。调用 239 的请求头只在 GeoHarness 后端组装。

## 2. Agent 节点与统一对话

`sdg_239` 节点的默认能力：
`agent.chat`、`sdg.chat`、`sdg.evaluate`、`sdg.spatial`、`sdg.knowledge`、`sdg.web`。

Agent 对话仍通过 GeoHarness 的统一入口：

- `POST /api/agent/chat`
- `POST /api/agent/query`（强制简化 query 路径）
- `POST /api/agent/tasks`（多步骤任务；步骤 `capability` 选择节点）

原生适配器在进程内调用 239 的：
`POST /api/agent/orchestrate` → `POST /api/agent/query` / `POST /api/agent/chat` /
`POST /api/kb/ask` / `POST /api/web/answer`，组合成统一的
`answer / cards / actions / references / trace` 返回。239 的 Session 槽位仍按
GeoHarness 用户/会话命名空间隔离；请求体里只保留用户可见的 `session_id`。

节点健康探测使用 239 `GET /api/agent/status`，同样带双凭据。健康循环每 30 秒
重新加载节点；Token 刷新不需重启。

如需不用设置页、改用环境变量配置节点，可在 `GH_AGENT_NODES` 中直接声明
`kind: "sdg_239"`：

```json
{
  "id": "sdg-239",
  "name": "Geo-SDG 239",
  "kind": "sdg_239",
  "url": "http://192.168.100.239:8093",
  "apiKeyEnv": "GH_SDG_API_KEY",
  "bearerTokenFile": "/run/geoharness/sdg-sso-token",
  "capabilities": ["sdg.evaluate", "sdg.spatial", "sdg.knowledge", "sdg.web"],
  "timeoutMs": 120000,
  "maxConcurrency": 4
}
```

`bearerTokenEnv` 也可用；Token 文件每次调用时读取，便于外部刷新程序写新 Token。
旧的 `GH_SDG_GATEWAY_URL` / `GH_SDG_GATEWAY_KEY` 单节点便利变量仍指向
`sdg_gateway` sidecar，不是当前主路径。

## 3. `/api/sdg/*` 能力镜像

### 3.1 约定

- 路径镜像：`/api/sdg/<path>` 对应 239 的 `/api/<path>`；HTTP 方法与 239 一致。
- 认证：GeoHarness 用户 Cookie 或 `X-GH-Integration-Key`。
- 查询参数原样转发；POST 请求体为 JSON。
- 成功时返回 239 的原始 JSON（不改变字段结构）；上游 4xx/5xx 尽量保留原状态和
  JSON（239 的 401/403 映射为 `502 SDG_AUTH_REQUIRED`，便于提示刷新 SSO Token）。
- 除 239 认证失败外，本接口不重新组织 239 的结果；需要统一聊天卡片时使用
  `/api/agent/chat`。
- 响应上限 16 MiB；`spatial/render` 和 `spatial/snapshot` 超时为 1200 秒，其余按
  60–120 秒。
- 该路由只转发白名单路径，不是任意 239 代理；不会暴露 `/api/agent/sso-token`。

`GET /api/sdg/capabilities` 返回清单、方法、是否 admin-only、超时和当前配置状态。

### 3.2 能力清单

| 能力 id | 方法与路径 | 说明 | 访问 |
| --- | --- | --- | --- |
| `agent.query` | `POST /api/sdg/agent/query` | 简化通用 239 Agent | 用户/服务 |
| `agent.orchestrate` | `POST /api/sdg/agent/orchestrate` | Supervisor 意图/槽位 | 用户/服务 |
| `agent.chat` | `POST /api/sdg/agent/chat` | 239 空间 MGCI Agent | 用户/服务 |
| `agent.status` | `GET /api/sdg/agent/status` | 空间子 Agent 状态 | 用户/服务 |
| `llm.status` | `GET /api/sdg/llm/status` | 239 LLM 配置状态 | 用户/服务 |
| `llm.chat` | `POST /api/sdg/llm/chat` | 239 底层 LLM 消息接口 | 用户/服务 |
| `web.answer` | `POST /api/sdg/web/answer` | 通用问答兜底 | 用户/服务 |
| `auth.status` | `GET /api/sdg/auth/status` | 当前配置的 239 SSO 身份 | 管理员/服务 |
| `eval.score` | `POST /api/sdg/eval/score` | 指标评分与数值 | 用户/服务 |
| `eval.summary` | `POST /api/sdg/eval/summary` | 目标/国家评估摘要 | 用户/服务 |
| `analysis.run` | `POST /api/sdg/analysis/run` | trend/six-dim/anomaly/weakness/tradeoff/coupling | 用户/服务 |
| `vendor.eval-charts` | `POST /api/sdg/vendor/eval-charts` | 平台评估图表 tool01–tool06 数据 | 用户/服务 |
| `spatial.catalog.targets` | `GET /api/sdg/spatial/catalog/targets` | 空间目标清单 | 用户/服务 |
| `spatial.render` | `POST /api/sdg/spatial/render` | 调用空间模型并返回图层/产物 | 用户/服务 |
| `spatial.snapshot` | `POST /api/sdg/spatial/snapshot` | 生成空间快照 | 用户/服务 |
| `kb.ask` | `POST /api/sdg/kb/ask` | 知识库问答 | 用户/服务 |
| `kb.graph` | `POST /api/sdg/kb/graph` | 指标知识图谱邻域 | 用户/服务 |
| `kb.doc` | `POST /api/sdg/kb/doc` | 读取知识文档 | 用户/服务 |
| `compat.overview` | `GET /api/sdg/compat/overview` | 兼容性总览（`?year=`） | 用户/服务 |
| `compat.country` | `GET /api/sdg/compat/country/{iso}` | 国家兼容性面板（`?year=`） | 用户/服务 |
| `user-memory.read` | `GET /api/sdg/user-memory` | 配置的 138 身份用户记忆 | 管理员/服务 |
| `reports.generated.read` | `GET /api/sdg/reports/generated` | 配置的 138 身份已生成报告 | 管理员/服务 |

调用示例：

```http
POST /api/sdg/eval/score HTTP/1.1
Host: 127.0.0.1:8787
Content-Type: application/json
Cookie: gh_session=...

{"country":"MEX","codes":["1.1.1"],"from":2024,"to":2024}
```

```http
GET /api/sdg/compat/overview?year=2024 HTTP/1.1
Host: 127.0.0.1:8787
X-GH-Integration-Key: <GeoHarness service key>
```

### 3.3 错误码

| 状态 | `error.code` | 含义 |
| --- | --- | --- |
| 503 | `SDG_NOT_CONFIGURED` | 未配置 `sdg-239` 直连节点 |
| 503 | `SDG_CREDENTIALS_MISSING` | 缺 API Key 或 SSO Token |
| 502 | `SDG_AUTH_REQUIRED` | 239 拒绝 API Key 或 SSO Token（通常是 Token 过期） |
| 504 | `SDG_TIMEOUT` | 239 能力请求超时 |
| 502 | `SDG_UPSTREAM_UNAVAILABLE` | 239 不可达或返回非 JSON |
| 502 | `SDG_RESPONSE_TOO_LARGE` | 响应超过 16 MiB |
| 403 | `FORBIDDEN` | 非管理员/服务密钥访问受限能力 |
| 404 | `NOT_FOUND` | 未在白名单中的能力路径 |
| 405 | `METHOD_NOT_ALLOWED` | 方法不匹配 |

## 4. 验证

### 4.1 自动化

全工作区测试覆盖（2026-12-24）：

- `cargo test --workspace`：**406 passed, 0 failed**；
- 新增 `tests/sdg.rs` 集成测试覆盖双凭据头、白名单、查询转发、admin-only
  限制、服务密钥、239 401 映射、未配置报错；
- 设置页测试改为模拟真实 239 的 `/api/agent/orchestrate`、`/api/agent/query`、
  `/api/agent/status`，验证 `sdg_239` 节点、Token 必需、凭据只写不读、设置覆盖
  环境节点时保留 API Key/Token；
- `npm run typecheck`、`npm run build` 通过。

### 4.2 真实 239 联调

2026-12-24 使用文档提供的测试 138 账号完成真实 SSO 登录，并通过 239
`/agent-sso-token.html` 取得 Token 后，在 GeoHarness 测试实例中完成：

| 请求 | 结果 |
| --- | --- |
| `POST /api/agent/chat`（墨西哥 2024 SDG3） | 200，统一表格卡，`tool=database.summary` |
| `POST /api/sdg/eval/score` | 200，返回指标项 |
| `POST /api/sdg/eval/summary` | 200，返回目标摘要 |
| `POST /api/sdg/analysis/run`（trend） | 200，返回 ECharts option |
| `POST /api/sdg/vendor/eval-charts` | 200，返回图表 items |
| `POST /api/sdg/kb/ask` / `kb/doc` / `kb/graph` | 200 |
| `GET /api/sdg/compat/overview` / `compat/country/MEX` | 200 |
| `GET /api/sdg/spatial/catalog/targets` | 200，6 个目标 |
| `POST /api/sdg/spatial/render`（MEX 15.4.2 2020） | 200，返回 WMS 图层 |
| `POST /api/sdg/spatial/snapshot` | 200，返回快照 URL |
| `GET /api/sdg/llm/status` / `auth/status` / `user-memory` / `reports/generated` | 200 |
| `POST /api/sdg/agent/chat`（蒙古 MGCI） | 200，返回数值、动作和 trace |
| Settings 卡片 “通过 SSO138 获取 Token” + 保存 | 弹窗回传 Token，保存后有效期刷新 |

真实测试没有把 API Key、SSO Token、138 密码写入仓库；仓库测试只使用 mock 凭据。

## 5. 安全清单

- [ ] 239 API Key 和 SSO Token 只在服务器 0600 文件中；不写日志、不返回浏览器。
- [ ] 不把 239 API Key/Token 放进 URL、Git、前端 dist 或任务步骤中。
- [ ] 138 SSO 测试账号使用后建议改强密码；生产使用受控管理员/服务账号。
- [ ] 239 的 CORS `*` 不是授权边界；仍然必须要求 API Key + SSO Token。
- [ ] GeoHarness API 继续要求用户 Cookie 或自己的 `X-GH-Integration-Key`。
- [ ] 只有管理员能保存/删除设置页凭据；成员只看到健康与配置状态。
- [ ] `user-memory`、`reports.generated`、`auth.status` 只对管理员/服务密钥开放。
- [ ] 在 TLS/内网边界后部署；GeoHarness→239 的连接走内网并受防火墙保护。
- [ ] Token 过期时，健康探测和作业错误应显示 `SDG_AUTH_REQUIRED`，不要静默重试
      大量 401。

## 6. 边界与后续

- 一个 `sdg` 槽位、一个管理员 138 身份；未实现每 GeoHarness 用户独立 239 Token。
- 239 SSO Token 24 小时需人工（或后续刷新服务）重新授权；目前没有后台静默刷新
  Token 的机制。
- `/api/sdg/*` 暴露底层能力与 API 数据，不重建 239 浏览器的完整 ECharts/工作流
  交互；需要图表 option 的调用方可以直接用 `vendor/eval-charts` 或
  `analysis/run` 返回值。
- 240 尚未启用这套双凭据/SSO 机制；仍使用原有 `satellite_external` 适配。
- 旧 sidecar 仍保留在 `rust/crates/gh-sdg-gateway`，并新增了对 239 双凭据
  （`SDG_UPSTREAM_API_KEY` / `SDG_UPSTREAM_BEARER_TOKEN`）的支持；生产主路径
  不再要求部署它。部署历史见 [`DEPLOY_239_SIDECAR.md`](DEPLOY_239_SIDECAR.md)。

相关文档：

- 旧版 sidecar 设计与多智能体任务说明（历史）：[`SDG_AGENT_INTEGRATION.md`](SDG_AGENT_INTEGRATION.md)
- 240 地球卫星观测 Agent：[`SATELLITE_240_INTEGRATION.md`](SATELLITE_240_INTEGRATION.md)
- 部署与环境变量：[`../DEPLOYMENT.md`](../DEPLOYMENT.md)
- 集成证据：[`../evidence/2026-12-24-sdg-direct-integration.md`](../evidence/2026-12-24-sdg-direct-integration.md)
