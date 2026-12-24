# 2026-12-23 Geo-SDG Agent and multi-agent task integration

> **Superseded 2026-12-24:** The primary 239 path is now the native direct
> dual-credential integration and the `/api/sdg/*` capability mirror. See
> [`2026-12-24-sdg-direct-integration.md`](2026-12-24-sdg-direct-integration.md).
> This note records the 2026-12-23 sidecar design and test run.

> 后续同日工作（启动导入优化、239 部署方案和 240 卫星 Adapter）记录在
> [`2026-12-23-startup-and-satellite-adapter.md`](2026-12-23-startup-and-satellite-adapter.md)；
> 该次测试为 401 项；设置页配置实现见 [`2026-12-23-agent-settings-ui.md`](2026-12-23-agent-settings-ui.md)。

## Scope

Implemented on the Rust GeoHarness baseline the 239 Geo-SDG integration path described in
`Geo-SDG工作台Agent接口与138接入说明.md`:

- a new `gh-sdg-gateway` sidecar deployed on 239, calling 239's Agent HTTP API over loopback
  with API-key authentication;
- Rust GeoHarness agent-node configuration, health, routing, session namespace isolation and
  synchronous `/api/agent/chat` / `/api/agent/query`;
- persisted, asynchronous multi-step agent tasks with dependency ordering, capability routing,
  templates, retries, cancellation, resume and restart recovery;
- deployment/operations documentation and a March 2027 resource assessment.

This is a Rust-only addition. The TypeScript reference server and the Python legacy version
were not changed.

## Added / changed areas

| Area | Files |
| --- | --- |
| 239 gateway | `rust/crates/gh-sdg-gateway/` |
| Agent nodes, auth, sync API | `rust/crates/gh-api/src/agents.rs` |
| Task engine and storage | `rust/crates/gh-api/src/agent_tasks.rs` |
| Rust routes/startup | `rust/crates/gh-api/src/lib.rs`, `rust/crates/gh-server/src/main.rs` |
| Tests | `rust/crates/gh-api/tests/agents.rs`, unit tests in the modules above |
| Integration/deployment | `docs/agents/SDG_AGENT_INTEGRATION.md`, `deploy/sdg-gateway.*`, `deploy/geoharness.env.example` |
| Launch assessment | `docs/MARCH_2027_DEPLOYMENT.md` |
| Docs | `README.md`, `rust/README.md`, `docs/DEPLOYMENT.md`, `docs/specs.md` |

The new task file is `agent-tasks.json` beside `store.json` (override `GH_AGENT_TASKS_FILE`).
It is independent of `store.json`; per-step progress therefore does not rewrite the main state
file.

## Verification

Run on 2026-12-23 with the local SDK/toolchain linker workaround:

```text
cargo test --workspace
  394 passed; 0 failed

cargo test -p gh-sdg-gateway
  10 passed; 0 failed

cargo test -p gh-api --test agents
  7 passed; 0 failed

cargo test -p gh-api --lib agent_tasks
  5 passed; 0 failed
```

The tests use real loopback HTTP agent-node mocks and exercise:

- API-key enforcement, health checks, public `/healthz`;
- Supervisor routing, query vs spatial request fields and context mapping, KB/web fallback,
  direct chat replies, orchestration-failure fallback, timeouts;
- user-cookie and `X-GH-Integration-Key` authentication;
- capability-routed multi-node task execution, `depends_on`, answer templates, final step,
  idempotent replay, cancellation, resume after failure, and crash-recovery state transition.

No real 239 end-to-end run was possible: the gateway has not been deployed on 239 and no 239
API key/SSO test credential was provided. Mock tests cover the HTTP contract; the 239
deployment and joint validation are called out as a P0 item in the resource plan.

## Local measurements used in the resource assessment

Local development state (`data/store.json`, 2026-12-23):

- 229 MB state file; 102 runs; 498 plans; 505 tasks; 429 jobs; 828 cards; 158 sessions.
- `data/` 3.1 GB; `data/runs` 2.2 GB.
- Run evidence (inside the state file) about 249.6 MB total, average ~2.45 MB/run, max ~37.1 MB.
- Run output folders average ~5.3 MB, max ~68.6 MB.
- Phase-8 benchmark (30 cases): ~51 minutes total, average ~102 s, max ~685 s per run.

This exposed the main March risk: the current main JSON store still contains run evidence and
is rewritten in full on every state save. The new agent task store is separated, but run
evidence must be separated before high-volume launch. The resource plan and
`docs/MARCH_2027_DEPLOYMENT.md` record the P0 migration and sizing implications.

## Security notes

- The 239 gateway requires `X-SDG-Integration-Key`; keys are environment-only and never returned
  by `/api/agents`.
- 239 credentials remain on the gateway; GeoHarness's own service auth is a separate
  `X-GH-Integration-Key`.
- 239 `session_id` values are namespaced by GeoHarness user/service identity before being sent
  upstream, and restored in the public response.
- The 239 gateway is intended to run on 239 and call 239 over loopback. Firewall restrictions
  and API-key rotation remain deployment requirements; the sidecar does not enable CORS.
