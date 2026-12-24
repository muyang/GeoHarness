# GeoHarness server — Rust 重写

TypeScript 服务端（`server/`，约 1.5 万行）的 Rust 实现，保持与现有前端和
Python geonode 的接口兼容：**React 前端不用改，geonode 协议不动**。

## 现状

| 能力 | 状态 |
|---|---|
| 状态文件（`data/store.json`）读写，未知字段原样保留 | ✅ |
| `GET /api/health` | ✅ |
| `POST /api/auth/register` · `login` · `logout` · `GET /api/auth/me` | ✅ |
| `GET /api/cards`（关键词 + 概念检索、过滤、`view=list`） | ✅ 37 张种子卡片 |
| `GET /api/cards/:id`（level / live / usedBy / reviews / owner） | ✅（`movement` 策略未移植） |
| `GET /api/kg` · `GET /api/goals` · `GET /api/runs/summary` | ✅ |
| `POST /api/tasks/parse`（规则解析：目标匹配、区域、时段、输出与验收） | ⚠️ 无地名解析、无复合/追问 |
| `POST /api/plan`（契约规划：按语义绑卡、连线、报告问题） | ⚠️ 无校验器全集、无回退/修复、无 LLM |
| `POST /api/runs` · `GET /api/runs` · `GET /api/runs/:id` · `POST /api/runs/:id/review` | ✅ 在真实节点上跑通完整链路 |
| `POST /api/plan/validate`（结构校验：卡片、端口、连线、DAG、任务缺口） | ⚠️ 无时序/CRS/可用性校验 |
| `POST /api/diagnose`（失败诊断，规则子集） | ⚠️ 只覆盖本构建会产生的失败，无 LLM |
| `GET /api/nodes`（配置节点 + 实时健康探测） | ✅ |
| `GET /api/agents`、`POST /api/agents/:id/check`（外部 Agent 节点） | ✅ |
| `POST /api/agent/chat`、`POST /api/agent/query`（用户 Cookie 或服务密钥） | ✅ 原生 `sdg_239` 直连（239 API Key + 138 SSO Token） |
| `GET /api/sdg/capabilities`、`/api/sdg/*` | ✅ 白名单镜像 239 Agent/工作台 22 项能力 |
| `POST /api/agent/tasks`、`GET`/`cancel`/`resume`（持久化多步任务） | ✅ 独立任务文件，队列/重试/恢复 |
| GeoMCP 执行（`geo.execute` 到真实节点） | ✅ 需要节点凭证（`GH_NODE_KEY`） |
| `POST /api/cards/validate`（平台方言 + GeoNexus 方言） | ✅ |
| `POST /api/cards`（登录 + 项目 editor + 归属与冲突规则） | ✅ |
| `GET`/`POST /api/projects`、`PUT`/`DELETE /api/projects/:id`、`GET /api/projects/stats` | ✅（请求 workspace 时返回 501） |
| `GET`/`POST /api/conversations`、`GET`/`PUT`/`DELETE /api/conversations/:id` | ✅（`runs` 历史待执行器移植后有数据） |
| 其余约 115 个 `/api/*` 路由 | ⛔ 返回 `501 {"error":"not ported yet"}` |

`501` 是刻意的：客户端收到 `404` 会以为"这个功能不存在"，而 `501` 明确表示
"还没移植"，日志和排查不会误导。

## 兼容性约定（都是为了能直接替换 TypeScript 服务）

1. **同一份状态文件**。字段名、类型、原子写入（`<file>.tmp` → rename）都照搬；
   未建模的字段走 `#[serde(flatten)] extra` 原样回写，Rust 服务不会因为不认识
   某个字段就把它丢掉。
2. **同一套口令格式**。`scrypt$<salt hex>$<hash hex>`，参数是 Node
   `scryptSync` 的默认值（N=16384, r=8, p=1, 32 字节）。老部署的用户无需重置口令。
3. **同一个会话 cookie**。`gh_session`，HttpOnly + SameSite=Lax，14 天；服务端只存
   token 的 SHA-256。
4. **同一个错误体**。`{"error": "..."}`，状态码沿用原实现的 400/401/404/409。

## 与 GeoNexus SDK 的关系

`geonexus-core`（v1.2.0）以 **vendor** 方式放在 `vendor/geonexus-core/`：

- 它负责 **GeoNexus 方言** 的 GeoCard 校验（`card_errors`）与 GeoMCP 信封/方法表；
- 平台自己的卡片（`gc:data/...` + `discoverable`）由 `cards.rs` 按
  `shared/schema/geocard.ts` 的规则校验。

**两套方言不能混用**，这不是偷懒：平台卡片没有 `geocard_version`、`name` 在
`discoverable` 里，SDK 的 schema 会直接判它不合法；反过来，GeoNexus 卡片也没有
`gc:` 形式的 id 和 `discoverable`。所以 `check_card` 先看有没有 `geocard_version`，
有就走 SDK，没有就走平台规则——两条路各自只有一份实现。

刷新 vendor：

```bash
scripts/sync-geonexus-core.sh /path/to/GeoNexusSDK-Rs
```

为什么不用 git 依赖：本机 cargo 取不到 github.com（`git ls-remote` 能连，cargo 的
fetch 超时），而且构建不该依赖远端可用。

## 跑起来（前端 + Rust 服务）

```bash
npm install                 # 只需一次
scripts/dev-rust.sh         # Rust 服务 8787 + Vite 8188
# 打开 http://127.0.0.1:8188
```

Vite 把 `/api` 代理到 `API_PORT`（默认 8787），所以浏览器里看到的数据来自 Rust 服务。
脚本会自动找 `ld-wrapper.sh`（本机链接器修复），健康机器上该分支不生效。

首屏是注册页：第一个账号自动成为管理员。注册后进入工作台，产品市场显示 37 张种子卡片。

**注意**：工作台挂着 MapLibre 地图，需要 WebGL2。无头浏览器要加
`--enable-unsafe-swiftshader --use-angle=swiftshader`，否则地图组件抛错、整页空白。

## 运行

```bash
cd rust
cargo run -p gh-server           # 默认 127.0.0.1:8765
PORT=8899 GH_STORE=/tmp/state.json cargo run -p gh-server
cargo test --workspace           # 工作区测试
```

环境变量：`PORT`、`HOST`、`GH_STORE`（状态文件路径，默认 `data/store.json`）、
`GH_AREA`（`/api/health` 里的研究区名）、`GH_ADAPTER`。

Geo-SDG Agent 节点：推荐在 **Settings → Network** 中配置 239 地址、Agent API Key，
并用 “通过 SSO138 获取 Token” 获取当前约 24 小时有效的 SSO Token；也可通过
`GH_AGENT_NODES` 配置 `kind: "sdg_239"` 节点（API Key 与 `bearerTokenFile`/`bearerTokenEnv`）。
直连、认证、能力镜像和任务队列见
[docs/agents/SDG_239_DIRECT_INTEGRATION.md](../docs/agents/SDG_239_DIRECT_INTEGRATION.md)；
旧的 sidecar 方案保留在 [docs/agents/SDG_AGENT_INTEGRATION.md](../docs/agents/SDG_AGENT_INTEGRATION.md)
和 [docs/agents/DEPLOY_239_SIDECAR.md](../docs/agents/DEPLOY_239_SIDECAR.md)。
240 卫星观测智能体使用 `kind: "satellite_external"` 的 Adapter 节点，配置和凭证见
[docs/agents/SATELLITE_240_INTEGRATION.md](../docs/agents/SATELLITE_240_INTEGRATION.md)。
这两类接入也可以在 Web 的 **Settings → Network** 页面直接编辑（管理员；密钥只写不读，
保存在服务器 0600 文件）。

### 本机（macOS）特有的构建问题

这台机器的 `xcrun` 坏了、SDK 在 `/Volumes/mac/...`，直接 `cargo build` 会在
**链接阶段**失败。用仓库根的 `ld-wrapper.sh` 绕过：

```bash
SDK=/Volumes/mac/Library/Developer/CommandLineTools/SDKs/MacOSX15.5.sdk
export RUSTFLAGS="-C linker=$PWD/../.rust-toolchain/ld-wrapper.sh \
  -C link-arg=-syslibroot -C link-arg=$SDK \
  -C link-arg=-platform_version -C link-arg=macos -C link-arg=10.12 -C link-arg=15.5"
```

换一台正常机器不需要这段。

## 目录

```
crates/
├── gh-core/    领域类型：User / Project / Session、id 与时间格式、会话有效期
├── gh-store/   状态文件：加载、原子保存、用户与项目操作
├── gh-api/     HTTP：axum 路由、认证、错误体
├── gh-server/  二进制入口（geoharness）
└── gh-sdg-gateway/  旧版/可选 239 API Key sidecar（geoharness-sdg-gateway）
```

## 设计取舍

- **`gh-api` 用 `std::sync::Mutex` 包状态**：每个请求的处理是短小的同步段，
  没有跨 `await` 持锁。状态文件很小（KB 级），直接在请求里写盘，暂不引入
  异步存储层；等并发上来再换。
- **scrypt 在 dev profile 里单独开 `opt-level = 3`**：未优化的 scrypt 单次哈希要
  几秒，表现为登录超时——这是实测踩到的坑，不是理论顾虑。
- **不知道的 JSON 保留，不知道的路由报 501**：宁可"明确未实现"，也不要
  "看起来实现了但悄悄丢数据"。

## 种子数据

`rust/crates/gh-store/seed/seed.json` 由 TypeScript 的 `server/seed.ts` 导出，二进制启动时内嵌加载：

```bash
npx tsx scripts/dump-seed.ts     # 重新生成（37 卡片 / 47 概念）
```

这样目录只有一份定义；重新敲一遍 400 行卡片定义迟早会漂移。

## 任务解析（规则路径）

`POST /api/tasks/parse` 走的是 TypeScript 在没有配置语言模型时的同一条回退路径：

- **目标匹配**：55 个模板的正则（原样从 TS 导出，用 `fancy-regex` 编译，个别带前后瞻的模式也能跑），
  首个全匹配的模板胜出；否则按目录派生的开放目标（`kg:`）打分，阈值 4；
- **区域**：地图框选 > 命名区域 > 指标类无地点时**明确追问**（`status: missing`）> 研究区默认；
- **时段**："since 2020"、年份、月份、影像目标的默认夏季、需时段的默认上一整年、否则"最新数据"；
- **输出与验收**：来自模板；开放目标按 `goalById()` 的形状现造。

**对拍结果**：8 条问句（中英、含/goal、含时间、含地图框）与 TypeScript 的 `parseTaskRules` **8/8 完全一致**
（比较 goal / area / time / outputs / acceptance / lang）。

**未移植**（会在返回里体现）：

- **地名解析**（gazetteer）：所以指标类问题若只写了地名，会返回"请在地图上绘制区域"的追问，而不是假装用了研究区；
- 复合问题（"…且…前3"）、追问（"那 2023 年呢"）、案例目标（ENSO）；
- 语言模型解读：本移植没有配置模型，`interpretation.by` 恒为 `rules`。

## 规划器（契约路径）

`POST /api/plan` 走 TypeScript 在没有模型时的确定性路径：

- **有阻塞缺口就先问**（`needs_input` + `questions`），不猜；
- **按端口语义绑卡**：第一个输出需求找产出它的算子卡，算子的每个输入再去目录里找对应语义的卡（本地优先 → 已审公共 → 第三方）；
- **后续输出接前一步**：地图/报告读表格（`step:s1.table`），而不是读上一步画出来的地图；
- **照实返回**：跑不通的计划也照样返回，附 `report.issues`（`MISSING_INPUT` 等），状态 `failed`。

**与 TypeScript 对拍**（"population density in 2023" + 地图框选）：三步完全相同——
`zonal-density(values←worldpop-2020)` → `choropleth(features←step:s1.table, classes=5)` → `uncertainty-note(result←step:s1.table)`，两边都因 `zones` 未连接而 `failed`。

**未移植**：TS 的完整校验器（`TEMPORAL_MISMATCH`、`CARD_UNAVAILABLE` 等）、计划修复（`repairPlan`）、回退步骤（fallbacks）、循环组（groups）、LLM 规划。

## 接入 GeoNode

节点用环境变量配置，不做自动发现：

```bash
GH_NODES='[{"id":"ggpg","url":"http://100.83.183.86:9861","label":"GGPG Node"}]' \
GH_NODE_KEY='<节点凭证>' scripts/dev-rust.sh
```

- `GET /api/nodes` 会**实时探测**每个节点的 `geo.health`，返回 `status`（`ok` / `unreachable`）与完整健康信息；
- 执行器按卡片 binding 的 `geomcp://<node>/<skill>` 找到节点，用 SDK 的 GeoMCP 客户端发 `geo.execute`（`x-api-key` 头带凭证）；
- 节点的拒绝原样进入证据链，不做包装。

**实测**（GGPG Node，`http://100.83.183.86:9861`）：

```
ggpg | status ok | node: ggpg | protocol: geomcp | version 1.0.0
run  → s1 gc:operator/ggpg-layer node: ggpg
       check node:available True
       check execute False  [2011] A valid node credential is required
```

`geo.health` 与 `geo.capabilities` 无需凭证；**所有 `geo.execute` 都需要**（节点返回 2011）。所以真跑起来只差一个 key。

节点已声明的 skill：`layer.get`、`spectral-index`、`wbt`（342 个 WhiteboxTools 工具）、`job.status`、`place.*`（gazetteer）、`harvest.*`、`catalog.cards`、`catalog.knowledge`。

### 执行链路（已跑通）

一个三步计划在真实节点上的结果：

```
s1 gc:data/osm-bus-stops   @ gh-data-01    -> ok    (layer.get, 1343 个要素)
s2 gc:operator/choropleth  @ gh-compute-01 -> ok    (读 s1 的 path，写 map.json)
s3 gc:skill/uncertainty-note @ gh-compute-01 -> ok  (读 s1 的表)
运行: succeeded
```

要接通这三步，需要**四件**对齐（都踩过）：

1. 数据卡一律走 `layer.get`，卡片名放 `geocards`、区域放 `spatial`；
2. 卡片 id 两套写法：`gc:data/x` ↔ `gh.data.x`；
3. skill 名要剥掉版本后缀（`choropleth@1.0.2` → `choropleth`）；
4. **算子参数要嵌在 `params` 里**（`params.params` 才是节点校验的对象），
   且必须带 `out_dir`；上一步的产物按**真实路径**传给下一步，而不是占位引用。

OGE 卡片同样跑通：`gc:data/oge.mexico-mainland @ oge -> ok`，返回的是 OGE 表达式引用
（`service.getFeatureCollection("mexico_mainland")`），不是像素——符合 OGE 桥的设计。

## 校验与诊断

**`POST /api/plan/validate`** 返回 `{ok, issues, edges, passed}`，与前端契约一致（画布上显示"2 个错误，0 个警告"，问题节点标红）。

已实现的结构检查：

- `PLAN_TOO_LARGE`（>60 步）、`CYCLE`（自引用也算环）、`UNKNOWN_CARD`、`NOT_INVOCABLE`、`UNKNOWN_STEP`、`UNKNOWN_PORT`、`MISSING_INPUT`、`TASK_GAP`；
- `edges` 记录每条连线的状态（`valid` / `needs_rule`）。

**没有实现的是契约的一半**：时序重叠、CRS 兼容、valueKind 规则、节点可用性。所以报告说 `ok` 不代表一定能跑通——报告只声明它查过的内容。

**`POST /api/diagnose`** 是规则子集：覆盖本构建会产生的失败（节点未注册、本地适配器缺失、输入未连接、目录无产出卡片），其余给通用回答。`by` 恒为 `rules`；TS 里那条 LLM 兜底路径本移植没有。

## 后续

按依赖顺序推进：种子数据与卡片检索 → 项目/会话 → workspace 与执行器 →
协作（board）→ 其余路由。每块都以"TypeScript 的响应能对上"验收。
