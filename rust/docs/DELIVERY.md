# GeoHarness delivery baseline — Rust

Date: 2026-12-17 (switch to Rust); phase-8 update, Wuhan flood follow-up and acceptance-review follow-up 2026-12-20. Repository: `GeoHarness_Collab` (SDK 1.2.0). This note records the
decision, what changed to make the Rust server the default, what was verified, and the parity gaps that are
still open. Command-level evidence is in
[`docs/evidence/2026-12-17-rust-switch.md`](evidence/2026-12-17-rust-switch.md).

## 1. Decision: the Rust server is the baseline

**The supported server is now the Rust implementation** in `rust/` (`gh-core`, `gh-store`, `gh-api`,
`gh-server`), with the React web app and the Python GeoNodes. `npm run dev` builds and starts the Rust API
(`rust/target/debug/geoharness`); `npm run build:rust` builds the release binary used by `npm run start` and
the systemd reference unit. The TypeScript server in `server/` remains the **reference implementation**:
`npm run dev:ts` / `npm run start:ts` run it; it is the comparison target for parity.

The switch was made on request. **Current assessment (after the same-day planner follow-up): the switch is
complete at the configuration, default and documentation level. The plan-only parity target is met — Rust is
30/30 discovery and 30/30 composability against the TypeScript reference's 24/30 each — but the Rust baseline
is not yet delivery-ready.** The deterministic chain planner now covers indicator plans, composite
ratio/change/score/trend chains, period groups, fallbacks and honest gap refusals; the node artifact handoff
is fixed; automatic execution spot checks pass. Phase-2 added model-first reading of new tasks, runtime replanning, node job polling and root concurrency;
phase-3 added the model-first follow-up/query/retrieval/clarify/view-only branches and level scheduling of
triggered fallback chains; phase-4 adds rules-only question/search routing when no model is configured,
model-first multi-task parts, previous-selected zones and artifact download retries; phase-5 streams remote
artifact downloads under a per-read timeout; phase-6 adds model-failure question fallback, GeoKG citations and
discovery leads in answers, authorized workspace concurrency and fallback-cycle validation. `cargo test
--workspace` is 372 passing (§7). The executor expands plan loop groups, selects planned fallbacks when their primary step
fails, applies node checks/partial coverage, computes automatic acceptance, and runs batch/sweep jobs off the
HTTP handler. The phase-6 build's full 30-case `--run` (2026-12-19) completed **discovery 30/30, composability 30/30,
execution 29/29, acceptance 29/29** (§7); the phase-5 and phase-3 full runs also recorded 29/29. The phase-7 build's full 30-case `--run` (2026-12-20) completed **discovery 30/30, composability 30/30, execution 29/29, acceptance 29/29** (§7). The phase-8 build's plan-only run is **30/30 discovery and 30/30 composability** (§7); its full 30-case `--run` completed **discovery 30/30, composability 30/30, execution 29/29, acceptance 29/29**. Phase 8 closes the real local-workspace connector, re-placement of runtime-replanned and workflow-expanded steps, the GeoKG answer graph, resource-directory hits, GeoKG geo-entity mentions and live peer-knowledge refresh. Remaining
planner/runtime gaps: the chain planner's specialised shapes, workflow-internal fallback metadata, placement of
steps downstream of a runtime alternative, and the answer graph's missing goal/provider/licence node types;
unauthorized workspace-private steps remain on the guarded refusal path. §5 records the remaining small edges.
The TypeScript reference (`npm run dev:ts`) remains the comparison target.

## 2. What changed for the switch

| Area | Change |
| --- | --- |
| One default server | `scripts/dev.mjs` now builds and starts the Rust API (cargo required); `GH_SERVER=ts` / `npm run dev:ts` keeps the TypeScript server. `package.json` gained `dev:ts`, `build:rust`, `start` (release Rust), `start:ts`; `scripts/dev-rust.sh` is a wrapper for `dev.mjs`. |
| Existing data | Rust state loading accepts TypeScript's `passwordHash`/`createdAt`/`userCards` field names; a TS store has no Rust seed cards, so missing seed cards are backfilled on load. Users, projects, settings and sessions from the live TS store were loaded and used in the verification. |
| Catalogue | Rust imports each configured node's catalogue at startup (background). A cache under `data/cache/<node>-catalog.json` is read first; live imports write it; `POST /api/nodes/{id}/reload` forces a live refresh. The dev script and `deploy/geoharness.env.example` list the local GeoNodes in `GH_PEERS`. |
| Card semantics | Built-in GeoNodes (gh-data-01 / gh-compute-01) publish generic conversions of their cards. Importing them shadowed `gc:skill/uncertainty-note`, added 26 duplicate skills, and overwrote seed data cards such as `worldpop-2020` (their quantities became `data.generic`). The importer now keeps existing seed cards for built-in nodes and imports only new IDs; startup also restores a seed card whose stored copy is bound to a built-in node. Local card semantics then match the TS catalogue (828 vs 827 cards in this environment). |
| Quotas | `runsPerDay` and concurrent jobs are enforced for the account's plan and per project (429), and the run-entry routes (run, sweep, batch, rerun) plus the board run path (account limit) call the check. The project owner's cloud storage is enforced before runs and uploads (507); `/api/me/usage` counts cloud workspaces, owned projects' run outputs and uploads. |
| Registry | `POST /api/cards/{id}/submit`, `POST /api/reviews/{id}` and published-result cards now call the GeoNexus registry (`/cards`, `/cards/{id}/{decision}`) with `X-API-Key: $GH_REGISTRY_KEY`. Failures are reported in the response's `registry` string and do not pretend to have succeeded. |
| Health | `/api/health` now reports actual LLM availability (was hardcoded `false`). It reports `adapter`, `area`, registry reachability and card count. |
| Web host | Vite's default host is now `127.0.0.1` instead of a fixed LAN address. `API_HOST`/`API_PORT` are accepted by the Rust server; the dev script binds loopback by default. |
| Docs/deploy | README and `docs/DEPLOYMENT.md` describe the Rust baseline; `deploy/geoharness-api.service` runs the Rust binary; `deploy/geoharness.env.example` includes `GH_PEERS`. |

## 3. Verification (2026-12-17)

Environment: Node v22.22.1, Python 3.12.9, SDK 1.2.0 (core+sdk), local GeoNodes on :8791/:8792, registry
:8790, OGE bridge :8793, GGPG :9861, GeoKG :9871, LLM Qwen (model `deepseek-v4.1-flash-1214`). The Rust
server ran with the migrated TS store and the cache-backed catalogue.

- `cargo test --workspace`: **367 passing** (60 gh-core, 142 gh-api lib, 152 gh-api HTTP, 4 + 7 + 2 in the other suites).
- `/api/health`: `ok: true`, `llm: true`, `registry.cards: 828`, nodes online.
- `npm run typecheck` and `npx vite build` (reference frontend) were verified before the switch.
- `npm run dev` now builds and starts the Rust server: `/api/health` returned `adapter: local`,
  `geocard: rust`, `llm: true`, `registry.cards: 828`, and the nodes came up (7 data + 26 operator cards
  from gh-data-01 / gh-compute-01, 118 OGE, 672 GGPG).

### Benchmark (plan-only, 30 complex cases)

The benchmark is the same suite used for the TypeScript baseline (`bench/complex-tasks.json`).

TypeScript reference (2026-12-17): **discovery 24/30, composability 24/30** (no `--run`; execution and
acceptance not measured). Its result is in `docs/evidence/bench-2026-12-17.json`.

Rust final (2026-12-17, after the deterministic chain planner):

**discovery 30/30, composability 30/30** (plan-only; execution and acceptance not measured for all 30). Raw
rows: `docs/evidence/bench-rust-2026-12-17-final.json`. Every case passes, including the composite
ratio/change/score/trend chains, period loops, the fallback case and the expected honest refusal.

Rust intermediate (before the chain planner; historical): **discovery 15/30, composability 27/30**. Raw
rows: `docs/evidence/bench-rust-2026-12-17.json`.

Discovery failures (15): `yunnan-elev`, `mcda-wuhan-transit`, `mcda-wuhan-transit-zh`,
`mcda-africa-health`, `rate-hospitals-wuhan`, `tiled-kenya-hospitals`, `change-kenya-pop`,
`mcda-growth-transit`, `change-africa-forest`, `change-zh-wuhan`, `world-default-zh`,
`gap-tanzania-drc-hospitals`, `trend-kenya-pop`, `trend-zh-kenya`, `fallback-wuhan`.
Composability failures (3): `change-africa-forest`, `world-default-zh`, `gap-tanzania-drc-hospitals`.
On the same suite the TypeScript reference was discovery 24/30 and composability 24/30. Rust's validator
accepts more of the plans it emits, but its task understanding misses the expected cards in nine more
cases — almost all of them ratio/change/trend/multi-criteria questions.

At that intermediate point the gap was concentrated in **task interpretation and plan construction**, not
the catalogue: e.g. "Hospitals per 100,000 people by district in Wuhan" was read as `indicator.population`
instead of `composite.ratio`, and the template planner produced invalid composite chains. The rules parser
now derives the composite shapes and the chain planner builds the cards' declared ports (see §7).

### Spot checks

- After the card-semantics fix, a five-case spot-check (`gdp-sea`, `kenya-compound`,
  `mcda-africa-health`, `rate-hospitals-wuhan`, `change-zh-wuhan`) gave discovery 2/5, composability 5/5
  (plan-only). TS reference on those same five was not rerun cleanly; its full-suite numbers are above.
- Job/API flows (login with a TS-created account, projects, settings), peer catalogue import via cache and
  live nodes, node health, and the tests listed in §3 were exercised. Registry writes and quota 429 paths
  are implemented but still need dedicated integration tests (not covered by the current suite).
- **Execution spot check (initial, now fixed):** it failed with `input worldpop-2020-….tif is not on this
  node and the caller sent no URI`; §7 records the blob/artifact handoff fix and the successful manual
  execution chains (including the remote GGPG transfer). The automatic `bench --run wuhan-followup` still
  reports execution 0/1, but now with a valid-file error ("utf-8 codec can't decode …"), because the template
  planner produced a chain that feeds a raster to choropleth. That is a plan-construction issue.
- **No completion of the full plan+execute benchmark on Rust**; only the plan-only suite and execution spot
  checks were run.

## 4. Reproduce

```bash
# once: install a Rust toolchain and the Python SDK venv (README → Setup)
npm run dev                     # Rust API, GeoNodes, Vite; HOST=127.0.0.1 for loopback
# or, for the reference server:
npm run dev:ts
# checks
cargo test --manifest-path rust/Cargo.toml --workspace
npm run typecheck && npm run build
# benchmark (node up, an account that owns a project, LLM configured)
GH_BENCH_URL=http://127.0.0.1:8787 GH_BENCH_USER=… GH_BENCH_PASSWORD=… npm run bench
GH_BENCH_URL=http://127.0.0.1:8787 GH_BENCH_USER=… GH_BENCH_PASSWORD=… npm run bench -- --run
```

Before the first Rust run, copy `data/store.json` (the Rust server accepts the TS store; keep the copy for a
rollback to `npm run dev:ts`). The raw benchmark rows are written to `data/bench/<timestamp>.json` (runtime
data, not committed); record them with the environment.

## 5. Open parity gaps

1. **Planner/runtime parity beyond the plan-only suite.** The 30-case plan-only benchmark is at/above the
   reference (30/30 vs 24/30); the executor expands loop groups, selects planned fallbacks on failure, applies
   node checks/partial coverage and automatic acceptance, long-polls node jobs, replans a failed step with
   another public source, runs the plan's ready levels and triggered fallback closures concurrently, streams remote
   artifact downloads under per-read timeouts and retries them, and keeps independent-root prefetch for guarded paths. The phase-5 full
   `--run` completed at **29/29 execution and 29/29 acceptance**. Phase 8 expands workflow cards before
   placement and execution and re-places the runtime alternative step. Remaining small edges: the chain
   planner's specialised shapes; workflow-internal fallback metadata; placement of downstream steps when a
   runtime alternative changes its result's home; and the answer graph's missing TypeScript goal/provider/licence
   node types. Unauthorized workspace-private steps remain on the guarded refusal path.
2. AutoGIS is a Python bridge outside the crate (by design); OGE data movement to OGE is not implemented
   (OGE execution needs an account).
3. Registry write and quota paths need dedicated integration tests; the store migration covered users,
   projects, settings and sessions in one live store, not every historical state shape.

## 6. Acceptance checklist for a pilot

- [ ] `cargo test --manifest-path rust/Cargo.toml --workspace` is green; `npm run dev` starts the Rust API
      with nodes and the catalogue imports complete (check `/api/health` and `/api/nodes`).
- [ ] The pilot owner accepts §5, especially the composite-question gap; if not, run with `npm run dev:ts`
      for the pilot or schedule the planner port.
- [x] Natural-language questions produce a plan and an executing run; automatic execution spot checks pass on
      `wuhan-followup`, `gdp-sea`, `mcda-africa-health` and `fallback-wuhan`, plus the runtime loop/fallback
      checks in `docs/evidence/runtime-feature-checks.json`. The report and manifest open.
- [x] A full 30-case `--run` completed and was recorded: discovery 30/30, composability 30/30, execution
      **29/29**, acceptance **29/29** (expected-gap case excluded). Rows:
      `docs/evidence/bench-rust-2026-12-18-run-final.json`; phase-2 changes and data-service probes:
      `docs/evidence/2026-12-18-phase2.md`.
- [x] The phase-7 build repeats the full 30-case `--run` (2026-12-20) at **29/29 execution and 29/29
      acceptance**; rows `docs/evidence/bench-rust-2026-12-20-run-phase7.json`, narrative
      `docs/evidence/2026-12-20-phase7.md`.
- [x] The phase-8 build's real movement scenario passes **32/32** against a live local node and the Python
      GeoNodes; record `docs/evidence/movement-scenario-2026-12-20-phase8.json`.
- [x] The phase-8 build repeats the full 30-case `--run` (2026-12-20) at **29/29 execution and 29/29
      acceptance**; rows `docs/evidence/bench-rust-2026-12-20-run-phase8.json`, plan-only
      `docs/evidence/bench-rust-2026-12-20-plan-phase8.json`, narrative
      `docs/evidence/2026-12-20-phase8.md`.
- [x] The July 2026 Wuhan flood-exposure question parses to true Wuhan ADM3 districts, produces a valid
      five-step flood plan, and completes a run with all automatic acceptance checks; see
      `docs/evidence/2026-12-20-wuhan-flood-exposure-fix.md`.
- [ ] A TS-store account logs in, sees projects and settings; sessions survive a restart.
- [ ] Quotas: a member's low plan returns 429 after the daily allowance; a project quota does the same.
- [ ] Storage/card submission/review is verified against the registry in a staging environment.
- [ ] Backup of `data/` and secrets is taken; a restore has been tried once.
- [ ] The deployment's GH_PEERS excludes peers it does not want; the TypeScript fallback is documented.

## 7. Follow-up (same day): composite task rules + node handoff

**Node handoff (fixed, validated).** The executor now gives every file input a short-lived
`http://…/api/blob/{token}` URL (`GH_PUBLIC_URL`, expiry `GH_BLOB_TTL_MIN`), serves the file without a
session, pulls result files a remote node kept on its own host through `/artifact` into the run folder, and
rewrites the output path before later steps use it. The blocking HTTP calls run on OS threads so they don't
panic inside Tokio. Verification:

- A manual five-step plan (worldpop read → districts → zonal-statistics → choropleth → uncertainty note)
  succeeded; a second plan using the **remote GGPG 1 km WorldPop raster** succeeded and recorded a
  `transfer` check (`worldpop-2020-….tif (0.10 MB) fetched from ggpg`). All five steps were `ok`.
- `cg:skill/uncertainty-note` was restored by not importing the built-in GeoNodes' generic skill cards; the
  catalogue now matches the TS server (828 vs 827 cards in this environment).

**Composite rules (ported, task understanding only).** `parse_task_rules` now derives:
- `composite.ratio` (e.g. "Hospitals per 100,000 people by district in Wuhan" → hospitals ÷ population,
  scale 100000; `analysis.rate_per_population` output);
- `composite.change` / `composite.trend` (e.g. "武汉各区2010至2020年人口变化" → population change 2010→2020;
  "Population trend by province in Kenya, every 5 years" → trend from 2006 to latest, every 5 years);
- `composite.score` for multi-criteria questions, including criteria with `change` (e.g. population growth
  since 2010 + low transit coverage).

At that point the TypeScript model-first interpreter was not yet ported. The deterministic plan builder was
not ported either then: Rust used its simple chain builder (or the small LLM planner), which is why
composability dropped while discovery rose. The later planner and phase-2 rounds below supersede the plan result.

Intermediate plan-only benchmark (30 cases, no `--run`, superseded): **discovery 17/30, composability
23/30**; raw rows `docs/evidence/bench-rust-2026-12-17-after-composite-parse.json`, comparison in
`docs/evidence/2026-12-17-round2.md`. The TypeScript reference: 24/30 and 24/30.
`cargo test --workspace` is **307 passing**.

### Final planner round (same day)

The deterministic chain planner was implemented in `rust/crates/gh-api/src/planner.rs`:

- picks a data card by semantic, auth, coverage and declared `maxAreaDeg2` (so an OSM hospital query is
  refused honestly for the DR Congo, whose bbox exceeds the 150-square-degree cap);
- builds the card chain by port: zonal-mean / zonal-stats / zonal-density for rasters, point-count for
  points, pass-through for country tables;
- assembles composite `zone-ratio`, `zone-change`, `zone-trend`, `zone-score` (+ `zone-select`) and criteria
  with a change attached;
- emits a loop group for trends (`groups[].values`) and fallback steps that read a same-semantic card on
  another node; and
- returns `gaps` without a plan when no source can read a criterion, which the planner route does not let a
  model paper over with a different quantity.

It also pins period references (`card:<id>@2010`, `@2020`; request time on the node read) and the importer
keeps the seed semantics for built-in node cards. At that point: `cargo test --workspace` **303 passing**.

Plan-only benchmark after the port: **discovery 30/30, composability 30/30** (TypeScript reference 24/30
each), evidence `docs/evidence/bench-rust-2026-12-17-final.json`, raw rows and commands in
`docs/evidence/2026-12-17-round3.md`.

Execution spot checks on the final build (`bench --run`): `wuhan-followup`, `yunnan-elev`,
`mcda-africa-health`, `rate-hospitals-wuhan` and `fallback-wuhan` all succeeded (5/5). A sixth check,
`change-kenya-pop`, failed on the 2010 WorldPop download (`data.worldpop.org` disconnected) and a transient
### Round 4: loop groups and fallbacks at runtime (same day)

- `executor.rs` now expands `plan.groups` exactly once per value, rewrites `@each` card reads to the
  iteration's period, keeps sibling refs inside their iteration, and collapses `step:<id>.<port>[]` gathers
  into one list input (`series#0 …`). Verified with a manual three-period loop over the local bus-stop layer:
  `s1-2020`, `s1-2021`, `s1-2022` and the gathered `zone-trend` all ran; evidence
  `docs/evidence/runtime-feature-checks.json`.
- Planned fallback steps and their exclusive inputs are standby. When the primary step fails (or a named
  check fails), the fallback chain runs, its ports stand in under the primary's id, and the primary evidence
  records `replacedBy`. A manual fallback run with a missing primary source is evidence:
  `s1 failed`, `replacedBy: s4`, and the run succeeded.
- The executor reads node-returned checks, marks a step failed when they include a failed check, and keeps
  only-`coverage.complete` failures as a partial-coverage warning when there are output features. It adds
  the TypeScript plausibility checks (semantic/unit ranges) to evidence, evaluates `task.acceptance` the way
  `autoAcceptance()` does, and now handles data-read range checks. `wuhan-followup`, `gdp-sea`,
  `mcda-africa-health`, `fallback-wuhan` and targeted feature runs pass acceptance.
- Batch and sweep jobs now run on an OS thread and return a `running` job; clients poll `/api/jobs/{id}` as
  the TypeScript server expects. Sync batch execution caused the benchmark's HTTP client to time out after
  five minutes.
- Indicator zone levels now follow the country-aware rules from `zoneLevel()`: Kenya's counties are ADM1,
  other districts ADM2, Chinese districts ADM3 and China's missing ADM2 prefecture boundary falls back to
  ADM3. Previously every grouped question was ADM3, so a Kenya county question produced 2127 zones and took
  ~16 minutes per zonal step. Level-1 uses the available `ggpg.ne-admin1` layer (there is no `gb-adm1`).
- `cargo test --workspace`: **312 passing at that point** (now 354; 60 + 136 + 145 + 4 + 7 + 2). Tests cover loop expansion,
  `@each` refusal outside loops, standby selection, acceptance, retry classification, partial coverage,
  zone-level inference and the async job shapes.
- Node calls now respect `card.invocable.timeoutS` (600 s default, as in the TypeScript client) and retry
  transient transport failures twice with backoff (`GH_RETRY_BASE_MS`, default 2 s). This addresses the
  local `Resource temporarily unavailable` failures observed in the first full run.

Phase-2 commits add composite acceptance built from the method and criteria (fixing `world-default-zh`),
node job polling, runtime replanning with a public same-semantic source, independent-root parallel reads,
model-first reading of new tasks, and a China four-part area guard. The earlier build's full run
(`2026-12-18`, 19/29 execution and 18/29 acceptance) is kept as `docs/evidence/bench-rust-2026-12-18-run.json`;
its 10 failures were traced to external data services/node quality, and its acceptance false to the
composite-acceptance bug, all of which pass on the final build. The phase-2 build's final full run
(`--run`, 2026-12-18) records **discovery 30/30, composability 30/30, execution 29/29, acceptance 29/29**;
the expected-gap case is deliberately not executed and excluded from the execution denominator. Rows:
`docs/evidence/bench-rust-2026-12-18-run-final.json`. The data-service probe before that run found WorldPop
2010/2020 and World Bank LPI/forest reads responsive (World Bank forest engaged the job protocol), and the
final run exercised the previously failing services and node checks successfully. The 28/29 intermediate run
is `docs/evidence/bench-rust-2026-12-18-run-phase2.json`; it exposed a model-first area regression
(`china-maize` reduced to Hong Kong) that the rules/gazetteer-area guard fixed. See
`docs/evidence/2026-12-18-phase2.md` for the phase-2 record. The phase-3 build adds the model-first
interpreter's follow-up, query/retrieval, clarification and view-only branches (with a new answer endpoint
shape in the Rust API) and schedules triggered fallback closures by dependency level. Its final full run
(`--run`, 2026-12-18) also records **discovery 30/30, composability 30/30, execution 29/29, acceptance
29/29**; rows are in `docs/evidence/bench-rust-2026-12-18-run-phase3.json` and the narrative is in
`docs/evidence/2026-12-18-phase3.md`. `cargo test --workspace` is 333 passing (60 + 129 + 131 + 4 + 7 + 2).

The phase-4 build adds rules-only query/retrieval routing when no model is configured, model-first multi-task
parts, previous-selected zones, and transient artifact download retries. Its plan-only run is **30/30**, and
`cargo test --workspace` is **338 passing** (60 + 132 + 133 + 4 + 7 + 2). Its first complete full `--run` is
**27/29 execution and 27/29 acceptance**: `rate-hospitals-wuhan` failed at the GGPG Overpass job (`all
Overpass mirrors failed`) and `trend-kenya-pop` lost several GGPG artifacts on transfer (`error decoding
response body`). Both pass on targeted reruns (2/2). A second full run failed at `yunnan-elev` on the same
artifact-transfer path, and a preflight after adding three-attempt artifact retries still failed because
`cop-dem-90` could not be transferred. At that stage a clean full run on this build remained blocked by
external node service; see `docs/evidence/2026-12-18-phase4.md`.

The phase-5 build adds streaming artifact downloads. The old fetch used `reqwest`'s blocking `.bytes()`, which
applied the 600 s client timeout to the whole response body; a 28.8 MB `cop-dem-90` DEM arriving at a few tens
of KB/s exceeded that even though data was still arriving, and each retry started over. The fetch now streams
each response through `std::io::copy` into a temp file (timeout per read), retries transient failures, and
still sends the node's `x-api-key` (unauthenticated `/artifact` returns 401). `yunnan-elev` passed at 1606.5 s,
and the full 30-case `--run` completed **discovery 30/30, composability 30/30, execution 29/29, acceptance
29/29** (rows `docs/evidence/bench-rust-2026-12-19-run-phase5.json`, narrative
`docs/evidence/2026-12-19-phase5.md`). `cargo test --workspace` is still 338 passing.

The phase-6 build adds model-failure question routing, GeoKG case/paper citations and discovery leads in
answers, authorized workspace-private concurrency and fallback-cycle validation. Model calls that fail (or do
not settle on a task) now fall through to the rules intent check; the answer is rules-only and reports
`llmError`, with no second model call. Answers load peer case studies from `data/cache/*-knowledge.json` and
the embedded curated GIS knowledge; a lexical retrieval renders the same `answer.kg` shape
(`case:…`, `gis:…`, `cand:…`), grounds the LLM prompt and adds case examples as follow-ups. Authorized
workspace-private steps use the wave scheduler; an unverified loan remains on the guarded path for per-step
refusal evidence. The validator now rejects fallback wiring that depends on the step it replaces or is read by
consumers. `cargo test --workspace` is 346 passing. Its plan-only run is 30/30 and its full `--run` completed
**discovery 30/30, composability 30/30, execution 29/29, acceptance 29/29** (rows
`docs/evidence/bench-rust-2026-12-19-run-phase6.json`, plan-only
`docs/evidence/bench-rust-2026-12-19-plan-phase6.json`, narrative `docs/evidence/2026-12-19-phase6.md`). One
limitation is deliberate: the Rust answer's KG retrieval is lexical (not the TS graph activation), reads cached
peer knowledge, and does not yet include open-source resource hits or GeoKG geo-entity mentions.

### Phase 7 (2026-12-20): raster, quotas, guests, board and movement

Phase 7 adds the local raster adapter (`scripts/raster_io.py` with rasterio; GeoTIFF uploads and published
results, WGS84 coverage, native-CRS ports and bbox crops on read; 45 MB upload body limit and a GeoTIFF picker
in the workbench), enforced owner cloud storage (HTTP 507; usage now counts cloud workspaces, run outputs,
uploads and running jobs), persisted guest nodes/keys (keys in `GH_SECRETS_DIR/guest-node-keys.json`, mode 0600;
active stays restored at startup, expired stays removed and hidden), board reports from the parts' runs before
a merge, and board run/accept coverage. The movement checklist expands loops before placement; a run preflights
the expanded plan, refuses data needs before calling nodes, commits the grants it used (spending a `once` grant),
runs operator steps on the placed node, passes/reads restricted inputs in place, keeps restricted outputs on the
node, passes `_release` for granted releases, records movement evidence and renders movement flows, in-place
reads and kept outputs in reports. Node evidence outputs now carry the TypeScript-shaped `uri`/`file`/`geojson`
fields alongside the raw artifacts, and local workspace files use the UI/TS open/ask/stay policy vocabulary.
The real local-workspace connector path (loading `geo.describe`/`ws.profile` inventory and reading through the
resource tool) and re-placement of runtime-replanned/workflow steps remained open at phase 7. Phase 8 closes
them; the real movement scenario now passes 32/32.

`cargo test --workspace` is **354 passing** (60 + 136 + 145 + 4 + 7 + 2). New HTTP tests cover owner storage
accounting/507, guest keys/restart/expiry, board run/accept and pre-merge reports, raster upload/read and raster
result publication, loop-expanded placement, read-only checks, once grants (including a granted release) and a
workspace read/keep route with simulated nodes. The phase-7 plan-only run is **30/30 discovery and 30/30
composability** (`docs/evidence/bench-rust-2026-12-19-plan-phase7.json`). The full benchmark result:
**30/30 discovery, 30/30 composability, 29/29 execution, 29/29 acceptance** (rows `docs/evidence/bench-rust-2026-12-20-run-phase7.json`; plan-only rows `docs/evidence/bench-rust-2026-12-19-plan-phase7.json`; narrative `docs/evidence/2026-12-20-phase7.md`).


### Phase 8 (2026-12-20): runtime placement, GeoKG answers and the real connector

Phase 8 makes movement preflight cover steps that are not authored. Workflow cards are expanded into their
inner steps (nested workflows, exposed inputs/outputs and loop groups) before placement and execution. A step
produced at run time by the alternative-source replanner is placed again with the current mover state and
grants before it runs; private workspace/guest cards are never used as alternatives, and the plan endpoints
filter candidate cards to the caller so another user's workspace file cannot enter a plan.

Answers now use graph activation over catalogue cards, concepts, peer case studies, GIS knowledge and
discovery candidates instead of lexical card matching, and add open-source resource-directory hits and GeoKG
geo-entity mentions to both retrieval and generated answers. Peer knowledge is refreshed from
`catalog.knowledge` on node import/reload and merged into the answer graph (`docs/evidence/2026-12-20-phase8.md`).

The real local-workspace connector path is complete: `geo.describe` + `ws.profile` inventories become private
cards, resource-tool reads go through the connector, the per-workspace node key is persisted in
`GH_SECRETS_DIR/workspace-node-keys.json` (0600) and restored at startup, and restricted results stay on the
node unless an `ask` grant releases them. The real movement scenario passes **32/32**, including the kept and
released result paths (`docs/evidence/movement-scenario-2026-12-20-phase8.json`).

`cargo test --workspace` is **367 passing** (60 + 142 + 152 + 4 + 7 + 2). New tests cover workflow expansion
and re-placement in `/api/movement/check`, runtime alternative re-placement, graph activation, resource and
GeoKG entity hits, live peer knowledge, the real connector inventory/key lifecycle and planner visibility of
private workspace data. The phase-8 plan-only run is **30/30 discovery and 30/30 composability**
(`docs/evidence/bench-rust-2026-12-20-plan-phase8.json`). The full phase-8 benchmark result:
**30/30 discovery, 30/30 composability, 29/29 execution, 29/29 acceptance** (full rows
`docs/evidence/bench-rust-2026-12-20-run-phase8.json`; plan-only rows `docs/evidence/bench-rust-2026-12-20-plan-phase8.json`; narrative `docs/evidence/2026-12-20-phase8.md`).

### Post-phase-8 fix: the Wuhan flood-exposure question (2026-12-20)

The rules parser no longer forces every non-indicator question that mentions Wuhan onto the Central Wuhan
study-area box; named places now go through the gazetteer (`osm:R3076268`, true Wuhan outline, 13 ADM3
districts). The `flood.exposure` template now has a contract chain: Sentinel-1 mask → raster alignment
(`fraction`) → exposure overlay → zonal statistics over `ggpg.gb-adm3` → choropleth → uncertainty note. It
uses the latest available population (2020) and states that the available flood mask covers Central Wuhan
only, so the five outer districts have no flood cells and show zero. Missing resources return an honest gap,
and generic planning no longer duplicates an unconnected-input error on optional or required ports. The task
plans and runs successfully; the seven Wuhan benchmark cases were re-run at 7/7 discovery, composability,
execution and acceptance. Evidence: `docs/evidence/2026-12-20-wuhan-flood-exposure-fix.md`,
`docs/evidence/wuhan-flood-exposure-2026-12-20.json`,
`docs/evidence/bench-rust-2026-12-20-wuhan-fix.json`.

### Phase 9 (2026-12-20): acceptance readiness review

Every plan and run report now carries an acceptance-readiness review, separate from the task's
automatic acceptance checks. It reports four method criteria (scientific validity,
reproducibility, economy, credibility), a five-way data-fit audit (space, time, resolution,
source, quality), event-record evidence, and remediation actions. It searches a curated public
event registry, the visible data catalogue and peer knowledge; candidate event catalogues from
the resource directory are listed but not queried online. The rules path remains the planning
route when the model is unavailable. `POST /api/plan` attaches the review, and
`POST /api/plan/review` re-reviews an existing or hand-edited plan without replanning. The task
card, canvas inspector, results pane and reports show the verdict; reports also carry the plan's
assumptions. Private user/workspace cards are filtered by caller.

For the July 2026 Wuhan flood question the review finds **seven curated public event records**
(2026-07-07 to 2026-07-22) and the derived Sentinel-1 data card, but returns **not_ready**:
the event footprint is derived and has no independent validation, its coverage is about 1.7% of
the requested Wuhan bbox, the population vintage ends in 2020, and the quality criteria have no
validation report. The plan still runs (`run_3d577a93`, 13 districts, automatic acceptance 4/4),
but it is presented as an exploratory central-Wuhan result, not a full-Wuhan estimate. Evidence:
`docs/evidence/2026-12-20-wuhan-readiness-review.md` and
`docs/evidence/wuhan-readiness-2026-12-20.json`.

`cargo test --workspace` is **372 passing** (60 + 146 + 153 + 4 + 7 + 2); the web typecheck,
production build and 138 TypeScript tests pass. New tests cover event detection and
place/record matching, the method review, the data audit, remediation/source selection, the
ported `method_for` case citation and `/api/plan/review`. The 30-case benchmark was not rerun
because this review is attached after planning and does not change planning or execution. The
review is implemented in the supported Rust server and web app; the TypeScript reference server
has not been brought to parity for this new field.

## 8. Residual work before external production

1. Close the remaining small parity edges: the chain planner's specialised shapes; workflow-internal
   fallback metadata; placement of downstream steps after a runtime alternative; and answer-graph
   goal/provider/licence node types. Unverified workspace loans stay on the guarded refusal path.
2. Add integration tests for registry submission/review and store migration; quota and storage paths now have integration tests.
3. Re-run the full benchmark with `--run` after any further planner/runtime change; the phase-8 final build
   records **30/30 discovery, 30/30 composability, 29/29 execution, 29/29 acceptance** (rows
   `docs/evidence/bench-rust-2026-12-20-run-phase8.json`; plan-only
   `docs/evidence/bench-rust-2026-12-20-plan-phase8.json`). The TypeScript reference was not re-run in this
   phase.
4. Operations: restrict registration, automate backups, monitoring, TLS and key rotation; see
   `docs/DEPLOYMENT.md`.
5. The event registry is curated; connect live event-catalogue queries (e.g. GDACS/CEMS) when
   network access and rate limits allow. The review currently lists those catalogues but does
   not query them online.
