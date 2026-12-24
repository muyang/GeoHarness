# GeoHarness deployment and operations

Status: **reference runbook for a single-node, internal deployment**. The supported server is the Rust
implementation (`rust/`, built with cargo) and the React web app; the TypeScript server (`server/index.ts`)
is the reference implementation and remains available with `npm run dev:ts`. See `docs/DELIVERY.md` for
the verified baseline and the open parity gaps.

## 1. Topology

```
Browser ──HTTPS──▶ Nginx ──/api/*──▶ GeoHarness API :8787  (Rust release binary)
                     │                    │  registry key / session store in data/
                     └── static dist/     │
                                          ├─ GeoNexus registry :8790
                                          ├─ gh-data-01         :8791
                                          ├─ gh-compute-01      :8792
                                          ├─ OGE bridge         :8793 (optional)
                                          ├─ GGPG / GeoKG / Nino nodes (external, optional)
                                          ├─ LLM provider (optional; rules planner when absent)
                                          └─ 239 Geo-SDG platform (optional; direct API, X-API-Key + 138 SSO token)
```

All Python GeoNodes are loopback-only. Only Nginx is exposed. Data stays in `data/` beside the app:
`store.json` (accounts, projects, cards in projects, sessions, settings), `agent-slots.json`
(optional 239/240 endpoint settings), `registry.json` (catalogue),
`runs/`, `workspaces/`, `uploads/`, `published/`, `merges/`, `registry.json`, and
`agent-tasks.json` (async Geo-SDG agent task progress; separate from `store.json`).

## 2. Prerequisites

- Node.js 22 (the tree was verified with v22.22.1), npm, and a current stable Rust toolchain (`cargo`,
  `rustc`). `npm run dev` builds the Rust server on start; `npm run build:rust` builds the release binary
  used by `npm run start`.
- Python 3.12. The GeoNodes and Python-side checks need the SDK in a local venv:
  `python3.12 -m venv .venv` then install `geonexus-core[http]` and `geonexus-sdk[server,geo]` from the
  pinned SDK commit (see README → Setup), plus `pillow` and `rasterio` (the local raster adapter uses rasterio through `scripts/raster_io.py`).
  On the delivery machine the venv was linked to an existing SDK 1.2.0 environment; any venv with the two
  distributions at 1.2.0 works.
- The study-area data (`data/sources/wuhan/`) or another area populated with `npm run fetch`.
- Optional: an LLM key for the planner (rules-only planning still works), an OGE account for
  OGE execution, network access for GGPG/GeoKG peers.
- A reverse proxy (Nginx example in `deploy/nginx-geoharness.conf`).

## 3. Setup

```bash
npm ci
npm run build              # builds the React web app into dist/ (served by Nginx)
npm run build:rust         # builds rust/target/release/geoharness (Rust server)
npm run nodes              # registry :8790, gh-data-01 :8791, gh-compute-01 :8792, OGE bridge :8793
npm run start              # Rust API on API_HOST:API_PORT (default 127.0.0.1:8787)
```

`npm run dev` is the development launcher: it builds the debug Rust server, starts the nodes, waits for the
registry, starts the API and runs Vite on HOST:8188. It is fine for a quick local demo, not for a service.
`npm run dev:ts` runs the same nodes and Vite with the TypeScript reference server instead.

The Rust server imports each node's catalogue at startup (`catalog.cards` or `geo.describe`). A cached
catalogue under `data/cache/<node>-catalog.json` is used first so a restart does not wait on a slow peer;
`POST /api/nodes/{id}/reload` forces a live import and refreshes that cache. A state file written by the
TypeScript server is loaded directly: user/session keys use TypeScript's camelCase names, and missing seed
cards are backfilled on load. Local GeoNodes are configured peers, not registry-discovered ones, so
`GH_PEERS` must name them (the dev script and `deploy/geoharness.env.example` do).

The release deployment must include `scripts/raster_io.py` (or set `GH_RASTER_HELPER`), and its Python
environment must have `rasterio` for raster uploads/reads. The helper is only invoked for raster cards; vector
uploads and all runs without raster data work without it.

Copy `deploy/geoharness.env.example` to `/etc/geoharness/geoharness.env` and fill in at least
`GH_REGISTRY_KEY` (the same random value for nodes and API) and `GH_PUBLIC_URL` (must be reachable by the
nodes; blob links use it). When the deployment is on one host at `HOST:8188` during development, set
`HOST=127.0.0.1` or the address the machine actually has — the default dev hostname in this tree was
another machine's LAN address and fails on a different host.

Systemd reference units: `deploy/geoharness-nodes.service`, `deploy/geoharness-api.service`; start order is
nodes → API. The first registered account becomes site admin; admin can set roles and plans.

For the optional Geo-SDG 239 integration, an admin configures the 239 URL, Agent API Key and
SSO token in **Settings → Network** (the token is acquired through the SSO138 popup; it
currently expires after 24 hours). Alternatively configure a `kind: "sdg_239"` node via
`GH_AGENT_NODES` or use the legacy sidecar; see
[agents/SDG_239_DIRECT_INTEGRATION.md](agents/SDG_239_DIRECT_INTEGRATION.md). The old
sidecar deployment is [agents/DEPLOY_239_SIDECAR.md](agents/DEPLOY_239_SIDECAR.md).
The satellite observation agent at 240 uses an in-process Adapter node
(`kind: "satellite_external"`), requiring `X-External-App-Key` and an SSO bearer token;
see [agents/SATELLITE_240_INTEGRATION.md](agents/SATELLITE_240_INTEGRATION.md).
The legacy step-by-step 239 sidecar deployment plan is
[agents/DEPLOY_239_SIDECAR.md](agents/DEPLOY_239_SIDECAR.md).

## 4. Configuration

Environment variables used by the server (selected):

| Variable | Default | Meaning |
| --- | --- | --- |
| `API_HOST` / `API_PORT` | `127.0.0.1` / `8787` | API bind address/port (the binary also accepts `HOST`/`PORT`) |
| `GH_PUBLIC_URL` | `http://127.0.0.1:${API_PORT}` | public base for blob links handed to nodes |
| `GH_REGISTRY_URL` | `http://127.0.0.1:8790` | registry the nodes use (card submission/review) |
| `GH_REGISTRY_KEY` | generated per `npm run dev` | write key for registry; the local GeoNodes use it as their API key |
| `GH_PEERS` | `ggpg,oge,geokg` | nodes whose catalogues are imported; add `gh-data-01`, `gh-compute-01` for local data/compute |
| `GH_STORE` | `data/store.json` | accounts/projects/conversations/jobs store |
| `GH_DATA_DIR` | `data` | run/cache/data root (peer catalogue cache lives under `data/cache`) |
| `GH_WORKSPACE_DIR`, `GH_UPLOAD_DIR`, `GH_PUBLISHED_DIR`, `GH_MERGES_DIR` | under `data/` | files owned by projects and runs |
| `GH_SECRETS_DIR` | `~/.config/geoharness` | provider keys, per-project LLM keys, guest-node keys (`guest-node-keys.json`, 0600), workspace-node keys (`workspace-node-keys.json`, 0600) and agent credentials/token metadata (`agent-node-credentials.json`, 0600) |
| `GH_RASTER_PYTHON` | `.venv/bin/python`, else `python3` | Python interpreter with rasterio for local raster reads |
| `GH_RASTER_HELPER` | `scripts/raster_io.py` beside the app | path to the raster helper when the deployment moves it |
| `OGE_ACCOUNT_FILE` | `~/.config/geonexus/oge-account.json` | OGE account (0600) |
| `GH_AREA` | `wuhan` | study area name; sources under `data/sources/<area>` |
| `GH_RUN_PARALLEL` | 6 | steps a run starts at once |
| `GH_NODE_CONCURRENCY` | 4 | calls per node at once |
| `GH_JOB_PARALLEL` | 3 | batch/sweep items at once |
| `GH_CACHE_TTL_H` | 72 | step cache lifetime (hours) |
| `GH_BLOB_TTL_MIN` | 120 | lifetime of file links for nodes; links live in memory |
| `GH_RETRY_BASE_MS` | 2000 | retry backoff base |
| `GH_PEERS` | — | extra peers (name=url,…) |
| `ANTHROPIC_API_KEY` / `DASHSCOPE_API_KEY` / `OPENAI_API_KEY` / … | — | LLM provider key (or use Settings → LLM) |
| `GH_AGENT_NODES` | — | JSON array of external Agent nodes (e.g. `kind: "sdg_239"` or `satellite_external`) |
| `GH_SDG_GATEWAY_URL`, `GH_SDG_GATEWAY_KEY` | — | legacy single-node convenience for the old 239 sidecar; the current direct path is the settings page or a `sdg_239` node |
| `GH_SAT_APP_KEY`, `GH_SAT_SSO_TOKEN` | — | 240 external satellite Agent app key and SSO bearer token (or use a token file) |
| `GH_AGENT_INTEGRATION_KEY` | — | service key for server-to-server calls to `/api/agent/*` and task routes |
| `GH_AGENT_TASKS_FILE` | sibling `agent-tasks.json` | persisted agent task state; independent of `store.json` |
| `GH_AGENT_TASK_CONCURRENCY`, `GH_AGENT_TASK_QUEUE_LIMIT`, `GH_AGENT_TASKS_KEEP` | `4`, `100`, `200` | agent task worker limit, queue limit, retained task records |
| `GH_AGENT_CHAT_DEADLINE_MS`, `GH_AGENT_STEP_DEADLINE_MS` | `130000`, `240000` | synchronous chat / async step overall deadlines |

LLM keys may also be saved from Settings (server writes `~/.config/geoharness/llm-keys.json`, 0600) or per
project (project settings, 0600). A project key/model overrides the server-level choice for that project.

## 5. Health, monitoring and routine checks

- `GET /api/health` — `ok`, registry status, adapter kind, LLM availability, area. Use it as the liveness
  probe: `curl -fsS http://127.0.0.1:8787/api/health`.
- `GET /api/nodes` — peers with live health and which cards they host. The UI's *Settings → GeoNodes* also
  shows health, latency, skill counts, and lets an admin disable/reload/remove a peer.
- `GET /api/agents` and `POST /api/agents/:id/check` — configured 239/HTTP Agent nodes, key presence and
  latest health. The native `sdg_239` node probes 239 `/api/agent/status` with both credentials.
- `GET /api/sdg/capabilities` — callable 239 workbench capability mirror and configured state;
  `/api/sdg/*` exposes the whitelisted 239 APIs (evaluation, analysis, KB, spatial, compatibility,
  user memory, reports).
- The *Settings → Network* page has *Geo-SDG evaluation system (239)* and
  *Earth-satellite observation service (240)* cards. They call
  `GET/PUT/DELETE /api/agent/config/{sdg|satellite}`; only an admin can save. The
  non-secret endpoint config goes to `agent-slots.json` beside the state file
  (0600); the API keys and short-lived SSO tokens are write-only and go to
  `~/.config/geoharness/agent-node-credentials.json` (0600), not into `store.json`.
  For Geo-SDG the card uses the SSO138 popup to obtain/refresh the 24-hour SSO token.
- `GET /api/agent/tasks` and `GET /api/agent/tasks/:id` — async multi-agent task queue/progress; queued,
  running, succeeded, failed, cancelled and interrupted tasks are recorded. Cancelled/failed/interrupted
  tasks can be resumed.
- A finished run carries evidence, checks, timing, `manifest`, and reports; `GET /api/runs/:id` and
  `GET /api/runs/:id/report?format=html|md|json` are what to check after an incident.
- Jobs: `GET /api/jobs/:id` reports progress; interrupted jobs survive a restart and can be resumed from
  the workbench (steps already cached are reused).
- Logs: API/Node logs go to stdout (systemd journal with the reference units). The API also prints the
  adapter and LLM state at startup — confirm `llm=…` is what you expect.
- Disk: watch `data/runs`, `data/workspaces`, `data/uploads` and the step cache; runs are not auto-pruned.
  The step cache expires per `GH_CACHE_TTL_H`, but run folders stay.

Suggested cron (adjust to the host):

```cron
*/5 * * * * curl -fsS http://127.0.0.1:8787/api/health >/dev/null || logger -t geoharness "health probe failed"
```

## 6. Backup and restore

Back up (consistent snapshot: pause the API or copy quickly while idle):

```bash
tar czf geoharness-data-$(date +%F).tgz data/store.json data/registry.json data/runs data/workspaces \
    data/uploads data/published data/merges data/agent-tasks.json data/agent-slots.json
tar czf geoharness-secrets-$(date +%F).tgz ~/.config/geoharness ~/.config/geonexus/oge-account.json
```

Keep the secrets archive separate and protected. To restore: stop API and nodes, unpack into the same
paths, start nodes then API. The registry (`data/registry.json`) and the store are rebuilt from files; runs
and workspaces carry their own folders. Files referenced by absolute paths in old runs may not exist on a
new host — the manifests still record what was used.

## 7. Security checklist (single-host, internal)

- Put TLS in front; bind the API and GeoNodes to loopback or a private network.
- Generate a long random `GH_REGISTRY_KEY`; never ship the dev default.
- Change the first admin password; the site has no email password reset. Registration is open by design
  in this version — restrict `POST /api/auth/register` at the proxy or the network for an internet-facing
  deployment, or keep it behind an SSO gateway. There is no invite/admin-create-account endpoint yet.
- Keep `~/.config/geoharness/llm-keys.json`, per-project keys,
  `~/.config/geoharness/agent-node-credentials.json` and `~/.config/geonexus/oge-account.json`
  at mode 0600; do not commit them. `data/` contains users' sessions and private workspace cards.
- Disable/rotate provider keys if a host is shared; remove OGE credentials when not needed.
- Treat the 239 Agent API Key and 138 SSO Token as secrets: store them only via Settings → Network
  or server environment/token files, rotate the API key, and refresh the token before/after its
  24-hour TTL. The SSO token is bound to the 138 account; its user-memory/reports are readable only
  with a GeoHarness admin session or service key.
- Limit request size at the proxy (uploads are bounded in the API too); set timeouts above the longest
  expected run.
- Backups are the recovery plan; there is no built-in scheduled backup.

## 8. Upgrade

1. Snapshot `data/` and configs (section 6).
2. `git pull`; `npm ci`; if the SDK pin changed, reinstall both `geonexus-core` and `geonexus-sdk` in
   `.venv` to the pinned commit; `npm run build`; `npm run build:rust`.
3. Restart nodes, then API; run `cargo test --manifest-path rust/Cargo.toml --workspace`; optionally run
   the reference checks `npm test` and `npm run typecheck`; check `/api/health`.
4. Roll back by checking out the previous commit and restoring the data snapshot. Run records are
   immutable; a schema change should be announced in the release notes.

## 9. Known limits of this deployment

- OGE execution needs an OGE account; moving local/GGPG data to OGE is not implemented (see
  `docs/DELIVERY.md`).
- Scientific validity of a result is a human judgement; the platform records evidence, manifests and
  acceptance checks but does not certify correctness.
- The Rust baseline's open parity gaps (task-interpretation quality, the chain planner's specialised shapes,
  workflow-internal fallback metadata/downstream placement and answer-graph goal/provider/licence node types) are listed in
  `rust/PORT-STATUS.md` and `docs/DELIVERY.md`; the TypeScript reference server is available for comparison.
- The test suites depend on running GeoNodes, the Python venv and external peers; a clean CI run should
  provision them.
- No high-availability, multi-replica store, automated backups, or production monitoring stack is
  included; the store is a local JSON file and the step cache is on local disk.
- Every state save rewrites the whole JSON store. The repository's benchmark state is already
  about 229 MB because run evidence is embedded in the store. High-volume launches must separate
  run evidence from `store.json` first; see [MARCH_2027_DEPLOYMENT.md](MARCH_2027_DEPLOYMENT.md).
