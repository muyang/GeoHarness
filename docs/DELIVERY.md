# GeoHarness delivery baseline — Rust

Date: 2026-12-17 (switch to Rust). Repository: `GeoHarness_Collab` (SDK 1.2.0). This note records the
decision, what changed to make the Rust server the default, what was verified, and the parity gaps that are
still open. Command-level evidence is in
[`docs/evidence/2026-12-17-rust-switch.md`](evidence/2026-12-17-rust-switch.md).

## 1. Decision: the Rust server is the baseline

**The supported server is now the Rust implementation** in `rust/` (`gh-core`, `gh-store`, `gh-api`,
`gh-server`), with the React web app and the Python GeoNodes. `npm run dev` builds and starts the Rust API
(`rust/target/debug/geoharness`); `npm run build:rust` builds the release binary used by `npm run start` and
the systemd reference unit. The TypeScript server in `server/` remains the **reference implementation**:
`npm run dev:ts` / `npm run start:ts` run it; it is the comparison target for parity.

The switch was made on request. **Current assessment: the switch is complete at the configuration, default
and documentation level, but the Rust baseline is not yet delivery-ready.** The 30-case benchmark discovery is
15/30 against the TypeScript reference's 24/30, and a live execution spot check of a local single-indicator
question failed in the node data handoff (§3, §5). The default is Rust so its remaining work is visible and
testable; a pilot that needs today's understanding/execution quality should use `npm run dev:ts` (the
TypeScript reference) until the planner and handoff gaps are closed.

## 2. What changed for the switch

| Area | Change |
| --- | --- |
| One default server | `scripts/dev.mjs` now builds and starts the Rust API (cargo required); `GH_SERVER=ts` / `npm run dev:ts` keeps the TypeScript server. `package.json` gained `dev:ts`, `build:rust`, `start` (release Rust), `start:ts`; `scripts/dev-rust.sh` is a wrapper for `dev.mjs`. |
| Existing data | Rust state loading accepts TypeScript's `passwordHash`/`createdAt`/`userCards` field names; a TS store has no Rust seed cards, so missing seed cards are backfilled on load. Users, projects, settings and sessions from the live TS store were loaded and used in the verification. |
| Catalogue | Rust imports each configured node's catalogue at startup (background). A cache under `data/cache/<node>-catalog.json` is read first; live imports write it; `POST /api/nodes/{id}/reload` forces a live refresh. The dev script and `deploy/geoharness.env.example` list the local GeoNodes in `GH_PEERS`. |
| Card semantics | Built-in GeoNodes (gh-data-01 / gh-compute-01) publish generic `skill` cards for their operators. Importing them shadowed `gc:skill/uncertainty-note` and added 26 duplicate skills; the Rust importer now keeps the seed skill card and imports only the nodes' data/operator cards. Catalogue counts then match the TS server (828 vs 827 cards in this environment). |
| Quotas | `runsPerDay` is enforced for the account's plan and per project (429), concurrent-jobs limit is checked, and the run-entry routes (run, sweep, batch, rerun) plus the board run path (account limit) call the check. **Storage quota is still not enforced** (see §5). |
| Registry | `POST /api/cards/{id}/submit`, `POST /api/reviews/{id}` and published-result cards now call the GeoNexus registry (`/cards`, `/cards/{id}/{decision}`) with `X-API-Key: $GH_REGISTRY_KEY`. Failures are reported in the response's `registry` string and do not pretend to have succeeded. |
| Health | `/api/health` now reports actual LLM availability (was hardcoded `false`). It reports `adapter`, `area`, registry reachability and card count. |
| Web host | Vite's default host is now `127.0.0.1` instead of a fixed LAN address. `API_HOST`/`API_PORT` are accepted by the Rust server; the dev script binds loopback by default. |
| Docs/deploy | README and `docs/DEPLOYMENT.md` describe the Rust baseline; `deploy/geoharness-api.service` runs the Rust binary; `deploy/geoharness.env.example` includes `GH_PEERS`. |

## 3. Verification (2026-12-17)

Environment: Node v22.22.1, Python 3.12.9, SDK 1.2.0 (core+sdk), local GeoNodes on :8791/:8792, registry
:8790, OGE bridge :8793, GGPG :9861, GeoKG :9871, LLM Qwen (model `deepseek-v4.1-flash-1214`). The Rust
server ran with the migrated TS store and the cache-backed catalogue.

- `cargo test --workspace`: **303 passing** (60 gh-core, 107 gh-api lib, 123 gh-api HTTP, 4+7+2 in the other suites).
- `/api/health`: `ok: true`, `llm: true`, `registry.cards: 828`, nodes online.
- `npm run typecheck` and `npx vite build` (reference frontend) were verified before the switch.
- `npm run dev` now builds and starts the Rust server: `/api/health` returned `adapter: local`,
  `geocard: rust`, `llm: true`, `registry.cards: 828`, and the nodes came up (7 data + 26 operator cards
  from gh-data-01 / gh-compute-01, 118 OGE, 672 GGPG).

### Benchmark (plan-only, 30 complex cases)

The benchmark is the same suite used for the TypeScript baseline (`bench/complex-tasks.json`).

TypeScript reference (2026-12-17): **discovery 24/30, composability 24/30** (no `--run`; execution and
acceptance not measured). Its result is in `docs/evidence/bench-2026-12-17.json`.

Rust (2026-12-17, same store/settings, after the card-semantics fix):

**discovery 15/30, composability 27/30** (execution and acceptance not measured). Raw rows:
`docs/evidence/bench-rust-2026-12-17.json`.

Discovery failures (15): `yunnan-elev`, `mcda-wuhan-transit`, `mcda-wuhan-transit-zh`,
`mcda-africa-health`, `rate-hospitals-wuhan`, `tiled-kenya-hospitals`, `change-kenya-pop`,
`mcda-growth-transit`, `change-africa-forest`, `change-zh-wuhan`, `world-default-zh`,
`gap-tanzania-drc-hospitals`, `trend-kenya-pop`, `trend-zh-kenya`, `fallback-wuhan`.
Composability failures (3): `change-africa-forest`, `world-default-zh`, `gap-tanzania-drc-hospitals`.
On the same suite the TypeScript reference was discovery 24/30 and composability 24/30. Rust's validator
accepts more of the plans it emits, but its task understanding misses the expected cards in nine more
cases — almost all of them ratio/change/trend/multi-criteria questions.

The gap is concentrated in **task interpretation**, not the catalogue: e.g. "Hospitals per 100,000 people by
district in Wuhan" is read as `indicator.population` instead of `composite.ratio`, "武汉各区2010至2020年人口
变化" as population instead of `composite.change`, and "Which African countries have low life expectancy and
low GDP per capita? Top 10" keeps only GDP. The Rust rules parser has no rate/change/trend/multi-criteria
derivation; its LLM path only refines a rules task (and does not port the TypeScript model-first interpreter).
Its validator/planner does produce valid plans for the tasks it understands (composability improved to 5/5
on the post-fix spot-check).

### Spot checks

- After the card-semantics fix, a five-case spot-check (`gdp-sea`, `kenya-compound`,
  `mcda-africa-health`, `rate-hospitals-wuhan`, `change-zh-wuhan`) gave discovery 2/5, composability 5/5
  (plan-only). TS reference on those same five was not rerun cleanly; its full-suite numbers are above.
- Job/API flows (login with a TS-created account, projects, settings), peer catalogue import via cache and
  live nodes, node health, and the tests listed in §3 were exercised. Registry writes and quota 429 paths
  are implemented but still need dedicated integration tests (not covered by the current suite).
- **Execution spot check failed:** `npm run bench -- --run wuhan-followup` on the Rust dev stack returned
  discovery 1/1, composability 1/1, **execution 0/1, acceptance 0/1**. The error was
  `[2003] Skill 'choropleth' failed: input worldpop-2020-….tif is not on this node and the caller sent no
  URI`. The TypeScript reference had completed the same kind of local execution in its earlier spot check
  (2/2). A plan-only suite cannot see this; it blocks calling the Rust baseline delivery-ready.
- **No completion of the full plan+execute benchmark on Rust**; only the plan-only suite and this execution
  spot check were run.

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

1. **Task interpretation and composite planning** — the largest gap. Rust rules lack rate/change/trend/
   multi-criteria parsing; the LLM path is a rules-task refinement with a shorter prompt and only 200/60
   goal candidates (now raised to 400) and does not reproduce the TypeScript model-first interpreter. The
   30-case benchmark above quantifies it. Until this is ported, complex questions are weaker on Rust.
2. Local adapter reads GeoJSON (WGS84) only; raster uploads/results are still refused.
3. Guest nodes are in memory (the connector re-registers them).
4. Placement approximations: a `once` grant's use is not recorded by the checklist; a node's restricted
   output is counted downstream rather than with the TS consumer rule.
5. Board report only reports a merged version; the TS server can report from parts' runs without a merge.
6. Board `run`/`accept` are implemented but not covered end-to-end by tests.
7. Storage quota is not enforced (runs/day, concurrent jobs and project daily quota are).
8. AutoGIS is a Python bridge outside the crate (by design); OGE data movement to OGE is not implemented
   (OGE execution needs an account).
9. Registry write and quota paths need dedicated integration tests; the store migration covered users,
   projects, settings and sessions in one live store, not every historical state shape.
10. **Node data handoff (execution)** — a live local case failed because a data file produced/handled on one
    node was not transferred to the compute node with a URI/basis link; a plan-only suite does not catch
    this. This must be fixed before calling the Rust baseline execution-complete. See §3.

## 6. Acceptance checklist for a pilot

- [ ] `cargo test --manifest-path rust/Cargo.toml --workspace` is green; `npm run dev` starts the Rust API
      with nodes and the catalogue imports complete (check `/api/health` and `/api/nodes`).
- [ ] The pilot owner accepts §5, especially the composite-question gap; if not, run with `npm run dev:ts`
      for the pilot or schedule the planner port.
- [ ] A natural-language question with a single indicator produces a plan and an executing run; the report
      and manifest open. **Currently fails the execution spot check in §3; do not sign this off until fixed.**
      (Ratio/change/trend cases are not in the Rust baseline either.)
- [ ] A TS-store account logs in, sees projects and settings; sessions survive a restart.
- [ ] Quotas: a member's low plan returns 429 after the daily allowance; a project quota does the same.
- [ ] Storage/card submission/review is verified against the registry in a staging environment.
- [ ] Backup of `data/` and secrets is taken; a restore has been tried once.
- [ ] The deployment's GH_PEERS excludes peers it does not want; the TypeScript fallback is documented.

## 7. Residual work before external production

1. Port the TypeScript model-first interpreter and rules composite derivation (rate, ratio, change, trend,
   multi-criteria) to Rust and rerun the 30-case benchmark against the TS numbers; do not call Rust at
   parity until discovery/composability match.
2. Close the adapter/board/guest/placement gaps or explicitly narrow the product scope.
3. Add integration tests for registry submission/review, quotas and store migration.
4. Complete the full benchmark with `--run` in a stable network window; record execution and acceptance
   rates for both servers.
5. Operations: restrict registration, automate backups, monitoring, TLS and key rotation; see
   `docs/DEPLOYMENT.md`.
