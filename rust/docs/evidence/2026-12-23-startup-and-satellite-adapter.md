# 2026-12-23 启动导入优化、239 部署方案与 240 卫星 Adapter

> **2026-12-24 更新：** 这里的 239 sidecar 不再是主路径；GeoHarness 现在用
> API Key + 138 SSO Token 原生直连 239。见
> [`2026-12-24-sdg-direct-integration.md`](2026-12-24-sdg-direct-integration.md)。
> 240 卫星 Adapter 与启动性能测量仍然有效。

## 范围

在 Rust GeoHarness 的既有 239 多智能体接入之上，完成：

- 解决启动时 peer 卡片“无变化也全量重写状态文件”的问题；
- 让 `/api/health` 在导入/大保存占用主状态锁时仍可回答；
- 增加 240 地球卫星观测智能体的 Agent Adapter；
- 给出 239 sidecar 的生产部署方案和 GeoMCP/Adapter 路线评估；
- 在本地 Rust 开发实例创建一个临时成员账号用于手工验证（凭据不写入仓库）。

## 启动导入优化

根因：

1. 每次 `import_catalog`/`merge_cards` 都无条件调用 `store.save`；本地状态文件 229 MB，
   828 张 peer 卡片中即使内容完全没变，也会为每个 peer 重写一次整个文件；
2. 导入任务的合并/保存在主状态锁内进行，因此 `/api/health` 也被阻塞；
3. health 为了计算 `llm` 字段还会再次获取主状态锁。

修改：

- 目录导入先比较卡片内容，只有卡片新增或内容变化才调用 `store.save`；无变化的缓存
  导入不再触发 229 MB 写入；
- `SharedState` 增加 `(users, cards, llm_available)` liveness 快照；health 读取快照，
  读取不到主锁时使用最后一次成功值；
- 新增不获取主锁的 `llm::available_in_state`。

2026-12-23 的 Rust 开发实例实测：

| 指标 | 旧 | 新 |
| --- | --- | --- |
| API 启动后 peer 导入完成 | 约 3 分 02 秒（11:49:53 → 11:52:55） | 约 6.4 秒（13:39:31 → 13:39:37.9） |
| 导入期间 `/api/health` | 主状态锁被占用，阻塞到导入完成 | 使用 liveness 快照，不等待主状态锁 |
| 本地 `npm run dev` 从命令到 API 可访问 | 约 5 分钟 | 约 1 分 23 秒（构建约 42 秒 + 229 MB 状态加载约 39 秒） |

新启动日志：`Finished dev profile`、`state loaded`、`[api] http://127.0.0.1:8787`
后，四个本地/远程 peer 在约 6 秒内完成；geokg 的“catalog.cards not found”警告是
上游 peer 未提供该能力，与本次导入优化无关。启动后的 health 返回
`{"ok":true,"geocard":"rust","llm":true,"registry":{"cards":828,...}}`。

**未改变的部分**：主状态文件仍有 229 MB，应用重启时仍要完整读取该 JSON；run
evidence 外置仍是 `MARCH_2027_DEPLOYMENT.md` 的 P0。本次没有把这项标记为已完成。

## 240 卫星 Agent Adapter

- 新增 Agent 节点类型 `satellite_external`（也接受 `satellite`）；
- 直接调用 240 的 `/api/v1/agent/external/chat`，自动转换请求、响应、卡片和 trace；
- 支持 `X-External-App-Key` + `Authorization: Bearer`，SSO Token 可从环境变量或
  0600 文件读取；
- 用进程内映射把 GeoHarness `session_id` 对应到 240 `conversationId`，不把外部会话 ID
  写入主状态文件；
- 新节点可以进入 `/api/agent/tasks` 的多步骤任务，并在同一任务中作为 SDG 步骤的依赖。

当前没有 240 的真实 `X-External-App-Key` 和 SSO business token，因此真实 240
端到端尚未执行。Mock 测试覆盖了认证头、请求/响应转换、会话续接和
“卫星步骤 → SDG 步骤”的复杂任务。

## 239 部署与路线

- 生产部署方案：`docs/agents/DEPLOY_239_SIDECAR.md`；
- 239 的 local-mode 只对 239 本机 `Host: 127.0.0.1/localhost/::1` 生效，因此推荐
  在 239 上部署 API Key sidecar，gateway 通过 loopback 调 239；
- 在 138 直接做 Adapter 或 GeoMCP 并不能消除 239 的认证边界；GeoMCP 是一种能力/
  卡片协议，不能代替认证。若要把 SDG 接入现有 GeoCard planner，可以后续在同一
  gateway 增加 GeoMCP facade 和卡片契约；本次没有声称已经完成；
- 当前没有 239 的 SSH/sudo 或真实 API 凭据，因此只完成了代码、测试、部署计划和
  mock 协议验证。

## 验证

最终 Rust 工作区测试（2026-12-23）：

```text
cargo test --workspace
  401 passed; 0 failed
```

关键新增/回归测试：

- `node::tests::an_unchanged_catalogue_does_not_rewrite_the_state_file`；
- `tests/http.rs::health_answers_while_the_state_lock_is_held`；
- `tests/agents.rs::the_satellite_240_adapter_maps_credentials_context_and_conversations`；
- `tests/agents.rs::a_satellite_step_can_feed_a_later_sdg_step_in_a_complex_task`。

本地运行验证：

- `GET /api/health` → 200，`geocard=rust`、`llm=true`、828 cards；
- 临时成员账号注册、登录成功（凭据只在会话中交付，不写入本文件）；
- 无 `GH_AGENT_NODES` 时 `/api/agents` 返回空列表，`/api/agent/chat` 返回
  `503 UPSTREAM_UNAVAILABLE`（提示配置节点），任务队列接口可用。

## 仍需真实环境确认

1. 239 本机 local-mode 可用性和 gateway 部署（需要 239 访问权限）；
2. 138↔239 私网/防火墙 8099 连通；
3. 240 外部应用密钥与 SSO Token/刷新方式；
4. 240 的 Token 是服务账号还是会话用户 Token，决定多用户授权边界；
5. 真实 239/240 的压力、限流和失败行为。
