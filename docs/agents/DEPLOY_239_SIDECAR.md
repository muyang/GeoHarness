# 239 Geo-SDG API Key sidecar 部署方案

> **2026-12-24 更新：** 239 已支持 CORS 与双凭据认证，当前主路径是 GeoHarness
> 原生直连（`sdg_239` + `/api/sdg/*`），不再要求部署本 sidecar。见
> [`SDG_239_DIRECT_INTEGRATION.md`](SDG_239_DIRECT_INTEGRATION.md)。本文保留为旧部署
> 的维护说明；sidecar 仍可使用，并新增了 `SDG_UPSTREAM_API_KEY` /
> `SDG_UPSTREAM_BEARER_TOKEN` 两个上游双凭据环境变量。

状态：2026-12-23  
适用：将 Rust GeoHarness（138 后端）接入 239 Geo-SDG 工作台。  
实现：`rust/crates/gh-sdg-gateway`；接入契约：`docs/agents/SDG_AGENT_INTEGRATION.md`。

## 0. 历史结论（2026-12-23）

本文最初编写时（239 只有 Cookie、无 CORS、无机器认证），推荐的方案是**在 239
主机部署已经实现的 `geoharness-sdg-gateway`**：

```text
138 浏览器
  → 138 GeoHarness (/api/agent/*，用户 Cookie 或服务 Key)
  → 239 gateway (:8099，X-SDG-Integration-Key)
  → 239 本机 127.0.0.1:8093 (/api/agent/orchestrate、query、chat、kb、web，local-mode)
```

当时的原因：

1. 239 除本机 local-mode 外只接受 `sdgplat_sso` HttpOnly Cookie；
2. 没有机器 API Key、没有 CORS；
3. 因此 138 后端不能直接用自己的身份调用 239。

这些条件已于 2026-12-24 改变：239 发布跨域双凭据后，主路径改为 GeoHarness 原生
直连；sidecar 只在需要旧部署兼容或作为额外网关进程时使用。sidecar 的上游
现在可以通过 `SDG_UPSTREAM_API_KEY` + `SDG_UPSTREAM_BEARER_TOKEN` 调用 239；
如果两者都不设置，仍会退回到旧的 loopback local-mode 假定，新版本 239 未解除
该限制时不要这样部署。

## 1. 前置条件

在 239 上确认：

- 239 工作台正在监听 `127.0.0.1:8093`（或实际的 loopback 端口）；
- 239 现有 `/api/agent/*`、`/api/kb/ask`、`/api/web/answer` 和
  `/api/llm/status` 在 239 本机 local-mode 可用（无 SSO Cookie，Host 为
  127.0.0.1/localhost）；
- 239 有 Linux systemd、sudo 权限；
- 239 上可安装/已有 Rust 工具链；如果 239 不能安装，可在具备相同 Linux
  libc/OpenSSL 的构建机交叉构建后只复制二进制；
- 239 上可用 `libssl-dev`、`pkg-config`（当前 Rust 工作区使用 native-tls）；
- 有一把新的 `SDG_INTEGRATION_KEY`（推荐 `openssl rand -hex 32`）。

**不要**把 `SDG_UPSTREAM_BASE` 写成 `http://192.168.100.239:8093` 来绕过 local-mode；
那会失去 local-mode 并触发 SSO 校验，导致 401。应使用
`http://127.0.0.1:8093`。`SDG_UPSTREAM_COOKIE` 保留为空；只有 239 的规则变化、
且确有受控 SSO 服务会话时才使用。

## 2. 构建

推荐在 239 上构建，避免 glibc/OpenSSL 版本不一致。

```bash
# Debian/Ubuntu 示例
sudo apt-get update
sudo apt-get install -y build-essential pkg-config libssl-dev

# 克隆/复制代码后，在仓库根目录构建
cd <repo>

# 独立仓库（GeoHarness_Collab）：
cargo build --release --manifest-path rust/Cargo.toml -p gh-sdg-gateway
ls -lh rust/target/release/geoharness-sdg-gateway

# GeoHarness monorepo 用下面两行代替：
# cargo build --release --manifest-path rust/rust/Cargo.toml -p gh-sdg-gateway
# ls -lh rust/rust/target/release/geoharness-sdg-gateway
```

如果只能离线交付，可在匹配的 Linux 构建机执行同样的命令，然后复制这个二进制
和 239 部署文件。当前 gateway 只连接 239 本机，不需要把 Rust 源码留在生产机。

## 3. 安装与 systemd

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin geoharness
sudo install -d -o geoharness -g geoharness /opt/geoharness-sdg-gateway
sudo install -m 0755 rust/target/release/geoharness-sdg-gateway \
  /opt/geoharness-sdg-gateway/geoharness-sdg-gateway

sudo install -d -m 0750 /etc/geoharness
sudo install -m 0600 -o root -g root \
  deploy/sdg-gateway.env.example /etc/geoharness/sdg-gateway.env
sudo editor /etc/geoharness/sdg-gateway.env

sudo install -m 0644 deploy/sdg-gateway.service \
  /etc/systemd/system/sdg-gateway.service
sudo systemctl daemon-reload
sudo systemctl enable --now sdg-gateway.service
```

上面安装命令使用独立仓库的 `rust/target`、`deploy/` 相对路径；monorepo 中对应
`rust/rust/target`、`rust/deploy/`。若二进制在另一台 Linux 构建机生成，把该二进制
复制到 239 后直接从 `install` 步骤开始。

`EnvironmentFile` 由 systemd 以 root 读取后注入进程，所以文件保持 root:root 0600
即可，不需要给 `geoharness` 用户读权限。服务单元的 `ProtectHome`、
`ProtectSystem` 和不写主状态的特性适合该 gateway。

## 4. 239 gateway 环境变量

复制 `deploy/sdg-gateway.env.example`，最少修改：

```ini
SDG_INTEGRATION_KEY=<openssl rand -hex 32>
SDG_UPSTREAM_BASE=http://127.0.0.1:8093
SDG_GATEWAY_BIND=192.168.100.239:8099
```

说明：

- `SDG_GATEWAY_BIND` 绑定 239 私有网口，供 138 后端直连；若前置 Nginx/TLS，
  改成 `127.0.0.1:8099`，由 Nginx 对外；
- `SDG_INTEGRATION_KEY` 必须是 138 与 239 共用的随机密钥；138 保存到它自己的
  环境文件，不在浏览器或响应中出现；
- 239 侧如果后续改用 192.168.103.x，`SDG_GATEWAY_BIND` 和防火墙地址同步更新；
- 239 双凭据模式下，可选设置 `SDG_UPSTREAM_API_KEY` 和
  `SDG_UPSTREAM_BEARER_TOKEN`（当前 SSO Token 24 小时，轮换后需重启 sidecar）；
  设置后 gateway 会在每个上游请求中发送 `X-API-Key` 与 `Authorization: Bearer`；
- `SDG_UPSTREAM_COOKIE` 仅用于受控迁移；不要再依赖“伪造 Host 即 local-mode”。
- 如果 239 平台不是 systemd 服务，去掉注释中的 `sdgplat.service` 依赖，并在
  239 服务启动完成后再启动 gateway。

## 5. 网络与防火墙

只允许 138 的**后端主机/网段**访问 gateway：

```bash
# 以 UFW 为例（按实际网卡名和网段修改）
sudo ufw allow from 192.168.100.138 to 192.168.100.239 port 8099 proto tcp

# firewalld 示例
sudo firewall-cmd --permanent --add-rich-rule=\
'rule family="ipv4" source address="192.168.100.138/32" port port="8099" protocol="tcp" accept'
sudo firewall-cmd --reload
```

不要把 8099 暴露到公网。239 的 local-mode 绕过 SSO 只允许从 239 本机调用；gateway
访问 239 的上游必须走 loopback。若 138 不能直连 239 私网，按 `MARCH_2027_DEPLOYMENT.md`
的跨云/专线方案放通，而不是开放公网。

## 6. 首次验证

在 239 上：

```bash
curl -fsS http://127.0.0.1:8099/healthz
```

`/healthz` 会进一步探测 239 的 `/api/llm/status`；非 200 返回 503，表示 gateway
自身活着但上游不可用，需先修 239。

从 138 后端测试（替换密钥）：

```bash
curl -fsS \
  -H 'X-SDG-Integration-Key: <SDG_INTEGRATION_KEY>' \
  http://192.168.100.239:8099/api/integrations/agent/query \
  -H 'content-type: application/json' \
  -d '{"question":"武汉2024年SDG3得分","options":{"mode":"query"}}'
```

同步 chat 接口为
`/api/integrations/agent/chat`，请求体使用 `message`；详细字段见
`docs/agents/SDG_AGENT_INTEGRATION.md` 第 2.3 节。

## 7. 138 GeoHarness 配置

部署完成后，管理员也可以直接打开 **Settings → Network**
（`http://127.0.0.1:8188/#/network`），在“Geo-SDG 评价系统（239）”卡片填写网关
地址和 Integration Key。该卡片写入固定的 `sdg-239` 节点，保存即生效，并把密钥
保存在服务器 0600 文件中；此时可以不用下面的环境变量方式。下面的 env 方式仍然
适合自动化部署或多节点场景。

在 138 的 GeoHarness 环境文件/启动环境中配置（示例，`GH_AGENT_NODES` 为单行
JSON；多节点时把对象加入数组）：

```ini
GH_SDG_GATEWAY_URL=http://192.168.100.239:8099
GH_SDG_GATEWAY_KEY=<SDG_INTEGRATION_KEY>
GH_AGENT_INTEGRATION_KEY=<另一把独立的 138 内部服务密钥>
```

或者显式配置：

```json
{
  "id": "sdg-239",
  "name": "Geo-SDG 239",
  "kind": "sdg_gateway",
  "url": "http://192.168.100.239:8099",
  "apiKeyEnv": "GH_SDG_GATEWAY_KEY",
  "capabilities": ["sdg.evaluate", "sdg.spatial", "sdg.knowledge", "sdg.web"],
  "timeoutMs": 120000,
  "region": "cn-east"
}
```

重启 Rust GeoHarness 后：

```bash
curl -fsS -H 'x-gh-integration-key: <GH_AGENT_INTEGRATION_KEY>' \
  http://127.0.0.1:8787/api/agents
curl -fsS -X POST -H 'x-gh-integration-key: <GH_AGENT_INTEGRATION_KEY>' \
  http://127.0.0.1:8787/api/agents/sdg-239/check
curl -fsS -X POST http://127.0.0.1:8787/api/agent/chat \
  -H 'content-type: application/json' \
  -H 'x-gh-integration-key: <GH_AGENT_INTEGRATION_KEY>' \
  -d '{"message":"test","session_id":"ops-smoke"}'
```

`/api/agents` 不返回密钥，只返回 `keyConfigured`。`/api/agent/chat` 也可以用
GeoHarness 用户 Cookie 调用。常见失败：

- 239 gateway 返回 401：检查 `X-SDG-Integration-Key` 两端是否一致；
- gateway `/healthz` 返回 503：239 平台/LLM 状态不可用，不是 138 的问题；
- 138 访问 239 超时：检查 138→239 私网路由/防火墙 8099；不要和 239 的
  SSO Cookie 混在一起；
- GeoHarness `/api/agents` 报配置错误：检查 `GH_AGENT_NODES` 是否为合法 JSON，
  `id` 不能重复。

## 8. 上线、回滚与密钥轮换

- **上线顺序**：239 平台 → 239 gateway（`/healthz` 200）→ 138 GeoHarness 配置 →
  138 `/api/agent/chat` smoke → 138 前端/调用方。
- **回滚**：在 138 移除 `GH_SDG_GATEWAY_URL`/`GH_AGENT_NODES` 的 239 节点并重启；
  gateway 本身可停用。gateway 不保存状态，回滚无数据迁移。
- **升级**：替换二进制 → `systemctl restart sdg-gateway`；不影响 239 和 138
  的状态文件。
- **轮换**：同时更新 239 `SDG_INTEGRATION_KEY` 和 138 `GH_SDG_GATEWAY_KEY`，重启
  gateway 与 GeoHarness。239 现有接口、138 用户 Cookie 都不需要改。
- **监控**：对 `http://239:8099/healthz` 和 138 `/api/agents` 做外部探测；
  查看 gateway `RUST_LOG` 时不要记录请求头/数据库凭证。

## 9. GeoMCP / Adapter 备选路线评估

| 路线 | 是否需要 239 侧改动 | 能否解决 SSO/CORS | 结论 |
| --- | --- | --- | --- |
| 239 sidecar API Key gateway（已实现） | 部署一个现有二进制/服务 | 能；gateway 在 239 本机走 loopback local-mode | **当前推荐并已具备代码** |
| 138 直接 Adapter 调 239 | 无 | 不能；138 无合法机器身份，也没有可用 239 Cookie | 不可行 |
| 239 上 GeoMCP facade | 需要新增服务/端点 | 解决不了认证；仍需本机身份或新 API | 可作后续；协议不会自动产生认证 |
| 239 团队发布 API Key/mTLS 外部 API | 需要 239 团队开发 | 能；可取消 sidecar | 长期最干净，但依赖 239 排期 |
| 240 卫星 Agent（本次） | 无；240 已有 external API | 需要 240 app key + SSO bearer，由 GeoHarness Adapter 带 | 已实现 Adapter 节点，见 `SATELLITE_240_INTEGRATION.md` |

如果希望 SDG 结果能被 GeoHarness 现有 GeoCard planner 自动选用，GeoMCP 才是
更进一步的目标：可以在同一个 239 gateway 进程上增加 GeoMCP（`/geomcp`）和卡片
语义，让 SDG 表现为 `sdg.evaluate`、`sdg.knowledge` 等带端口算子。当前版本的
多智能体控制面使用统一 Agent HTTP 契约；没有把这条 GeoMCP 路径伪装成已完成。

## 10. 当前阻塞

目前没有 239 的 SSH/sudo 部署入口，也没有 239 的应用密钥或真实登录凭据，
所以以上方案只完成了代码、mock 测试和文档，尚未在 239 实机执行。要完成真实
联调，需要确认：

1. 239 本机 local-mode 可用，上游地址/端口；
2. 239 上允许部署 systemd 服务和写入 `/opt`、`/etc/geoharness`、防火墙规则；
3. 138 到 239:8099 的私网连通性；
4. 138 GeoHarness 的实际运行目录、服务重启方式和环境文件。
