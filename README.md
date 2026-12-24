# GeoHarness

GeoHarness is a decentralized platform for collaborating on geospatial data and models.
This repository is the umbrella monorepo for three generations of GeoHarness. Each generation
is a self-contained snapshot in its own directory, with its original README and build files.

## Repository layout

| Directory | Generation | Status | Start here |
| --- | --- | --- | --- |
| [`python-legacy/`](python-legacy/) | Earliest Python implementation (v0.2.9 line) | Archived | [`python-legacy/README.md`](python-legacy/README.md) |
| [`typescript/`](typescript/) | TypeScript implementation (GeoHarness_Collab snapshot) | Reference implementation | [`typescript/README.md`](typescript/README.md) |
| [`rust/`](rust/) | Rust implementation (current development line) | Active development | [`rust/README.md`](rust/README.md) |

The Rust snapshot is complete: its Rust server workspace is at `rust/rust/`, and the snapshot
keeps the shared React web app, schemas, Python GeoNodes and TypeScript reference server
alongside it. The TypeScript snapshot contains the TypeScript API server and web app.
`python-legacy/` is the old standalone Python application, including its desktop client and
tests.

Run each version from its own directory and follow its README. There is no combined root
build. The root GitHub Actions workflow currently runs the legacy Python checks.

The 2026-12-23 Rust update adds the Geo-SDG 239 API-key gateway, multi-node Agent routing and
persisted multi-agent tasks; see [`rust/docs/agents/SDG_AGENT_INTEGRATION.md`](rust/docs/agents/SDG_AGENT_INTEGRATION.md)
and the March 2027 resource plan [`rust/docs/MARCH_2027_DEPLOYMENT.md`](rust/docs/MARCH_2027_DEPLOYMENT.md).
A follow-up Rust update adds the 240 satellite observation Agent Adapter, the 239 sidecar
deployment plan, and startup-import/health responsiveness fixes; see
[`rust/docs/agents/SATELLITE_240_INTEGRATION.md`](rust/docs/agents/SATELLITE_240_INTEGRATION.md),
[`rust/docs/agents/DEPLOY_239_SIDECAR.md`](rust/docs/agents/DEPLOY_239_SIDECAR.md) and
[`rust/docs/evidence/2026-12-23-startup-and-satellite-adapter.md`](rust/docs/evidence/2026-12-23-startup-and-satellite-adapter.md).
A further update makes both agent integrations editable from **Settings → Network** with
admin-only configuration and write-only credential storage; see
[`rust/docs/evidence/2026-12-23-agent-settings-ui.md`](rust/docs/evidence/2026-12-23-agent-settings-ui.md).
A 2026-12-24 Rust update replaces the SDG sidecar dependency with a native
`sdg_239` direct integration using `X-API-Key` + a 138 SSO bearer token, adds SSO138 token
acquisition to Settings, and mirrors 22 Agent/workbench capabilities under `/api/sdg/*`;
see [`rust/docs/agents/SDG_239_DIRECT_INTEGRATION.md`](rust/docs/agents/SDG_239_DIRECT_INTEGRATION.md)
and [`rust/docs/evidence/2026-12-24-sdg-direct-integration.md`](rust/docs/evidence/2026-12-24-sdg-direct-integration.md).
That update left the Rust workspace suite at **406 passing**.
A further Rust update (2026-12-24) connects the Workbench chatbox to configured 239/240
capability nodes: explicit satellite searches go to 240, SDG evaluations go to 239, follow-up
turns continue the node conversation, and 240 image results or 239 tables are rendered in the
chat. Missing node credentials are reported in chat with a Settings link; see
[`rust/docs/agents/WORKBENCH_CAPABILITY_ROUTING.md`](rust/docs/agents/WORKBENCH_CAPABILITY_ROUTING.md)
and [`rust/docs/evidence/2026-12-24-workbench-capability-routing.md`](rust/docs/evidence/2026-12-24-workbench-capability-routing.md).
The Rust workspace suite is **413 passing** as of 2026-12-24.

## 仓库结构

| 目录 | 版本 | 状态 | 入口 |
| --- | --- | --- | --- |
| [`python-legacy/`](python-legacy/) | 最早的 Python 版（v0.2.9 线） | 归档 | [`python-legacy/README.md`](python-legacy/README.md) |
| [`typescript/`](typescript/) | TypeScript 版（GeoHarness_Collab 快照） | 参考实现 | [`typescript/README.md`](typescript/README.md) |
| [`rust/`](rust/) | Rust 版（当前开发线） | 活跃开发 | [`rust/README.md`](rust/README.md) |

`rust/` 是当前完整的开发工作树：Rust 服务端在 `rust/rust/`，共享的 React 前端、schema、
Python GeoNodes 和 TypeScript 参考服务端也在该目录内。各版本的命令都在各自目录下运行。
2026-12-23 的 Rust 更新增加了 239 Geo-SDG API Key 网关、多节点 Agent 路由和持久化多智能体任务；
接入说明见 [`rust/docs/agents/SDG_AGENT_INTEGRATION.md`](rust/docs/agents/SDG_AGENT_INTEGRATION.md)，
3 月资源评估见 [`rust/docs/MARCH_2027_DEPLOYMENT.md`](rust/docs/MARCH_2027_DEPLOYMENT.md)。
后续 Rust 更新增加了 240 地球卫星观测 Agent Adapter、239 sidecar 部署方案，以及启动导入和健康
探测优化；见 [`rust/docs/agents/SATELLITE_240_INTEGRATION.md`](rust/docs/agents/SATELLITE_240_INTEGRATION.md)、
[`rust/docs/agents/DEPLOY_239_SIDECAR.md`](rust/docs/agents/DEPLOY_239_SIDECAR.md) 和
[`rust/docs/evidence/2026-12-23-startup-and-satellite-adapter.md`](rust/docs/evidence/2026-12-23-startup-and-satellite-adapter.md)。
另一次更新在 **Settings → Network** 增加了两个接入的编辑卡片（管理员配置、密钥只写不读、
配置文件外置）；见 [`rust/docs/evidence/2026-12-23-agent-settings-ui.md`](rust/docs/evidence/2026-12-23-agent-settings-ui.md)。
2026-12-24 的一次 Rust 更新用原生 `sdg_239` 直连取代 SDG sidecar：使用
`X-API-Key` + 138 SSO Bearer Token，并增加设置页 SSO138 Token 获取和 `/api/sdg/*`
22 项 Agent/工作台能力镜像；见
[`rust/docs/agents/SDG_239_DIRECT_INTEGRATION.md`](rust/docs/agents/SDG_239_DIRECT_INTEGRATION.md)
和 [`rust/docs/evidence/2026-12-24-sdg-direct-integration.md`](rust/docs/evidence/2026-12-24-sdg-direct-integration.md)。
该次更新后 Rust 工作区 **406 项测试通过**。
2026-12-24 的又一次 Rust 更新把工作台 chatbox 接到已配置的 239/240 能力节点：明确的
卫星影像查询路由到 240、SDG 评价路由到 239，后续追问继续该节点对话，并在工作台显示
240 影像结果或 239 表格；未配置凭据时在对话中提示并提供设置入口。详见
[`rust/docs/agents/WORKBENCH_CAPABILITY_ROUTING.md`](rust/docs/agents/WORKBENCH_CAPABILITY_ROUTING.md)
和 [`rust/docs/evidence/2026-12-24-workbench-capability-routing.md`](rust/docs/evidence/2026-12-24-workbench-capability-routing.md)。
Rust 工作区当前 **413 项测试通过**。

## Provenance

The three development histories were brought together without rewriting their commits:

| Snapshot | Source | Source ref at import |
| --- | --- | --- |
| `python-legacy/` | this repository's previous `main` | `41333a7` (v0.2.9 line) |
| `typescript/` | [`muyang/GeoHarness_Collab`](https://github.com/muyang/GeoHarness_Collab) `main` | `dabbdc7` |
| `rust/` | current development line of `GeoHarness_Collab` (previously local/unpushed) | `27e6448` |

The TypeScript and Rust snapshots were merged into this branch with `git subtree`, so their
commit histories remain reachable. The old Python `feat/shared-runtime-spec` and
`release/v0.2` branches and the release tags (`v0.2`, `v0.2.2`, `v0.2.9`, `v0.3`) remain at
their original commits; those historical branches still use the old flat Python layout.

The Rust line was updated through 2026-12-24 from source commits `c732435` (the 239 Geo-SDG agent
gateway and multi-agent task integration), then `f3ed9ce` (startup import performance,
239 deployment plan, and the 240 satellite Agent Adapter), and then `10fa1ec` (the Settings →
Network cards for both agent integrations), and then `41b4221` (native 239 SSO direct
integration and the `/api/sdg/*` capability mirror), and then `d333bd5` (Workbench chatbox
routing to 239/240 capability nodes); the original import was `27e6448`.

## License

Apache License 2.0. See [`LICENSE`](LICENSE).
