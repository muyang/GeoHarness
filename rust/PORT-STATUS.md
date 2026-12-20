# GeoHarness Rust port — status

> **Status: supported server (delivery baseline, switched 2026-12-17).** `npm run dev` builds and runs the Rust API. The TypeScript server (`server/`) is kept as the reference implementation (`npm run dev:ts`) and is the parity target for the gaps below. Plan-only discovery/composability is now 30/30 (reference 24/30 each); runtime loop groups, failure-triggered fallback selection, node checks, automatic acceptance, async batch/sweep jobs, node timeout/retry, and country-aware administrative levels are implemented. The phase-6 build's full 30-case `--run` is recorded at **29/29 execution and 29/29 acceptance** (discovery/composability 30/30; expected-gap case excluded from execution). The phase-7 build repeats the full run (2026-12-20) at the same rates; rows `docs/evidence/bench-rust-2026-12-20-run-phase7.json`. The phase-8 build's plan-only run is 30/30 discovery and 30/30 composability (rows `docs/evidence/bench-rust-2026-12-20-plan-phase8.json`) and its full 30-case `--run` completed **discovery 30/30, composability 30/30, execution 29/29, acceptance 29/29** (rows `docs/evidence/bench-rust-2026-12-20-run-phase8.json`). The phase-4 build added rules-only query/retrieval routing when no model is configured, model-first multi-task parts, previous-selected zones and artifact download retries; phase-5 streams remote artifact downloads under a per-read timeout; phase-6 adds model-failure question fallback, GeoKG citations/discovery leads in answers, authorized workspace concurrency and fallback-cycle validation. The plan-only run is 30/30. Phase 7 adds local raster uploads/reads/results, owner cloud-storage enforcement, persisted guest nodes/keys, board reports from parts and board run/accept coverage, and movement preflight/placement enforcement (in-place reads, kept outputs, release grants and once-grant consumption). Phase 8 expands workflow cards before placement/execution, re-places runtime alternative steps, uses graph activation for GeoKG answers with resource-directory hits and geo-entity mentions, refreshes peer knowledge from `catalog.knowledge`, and completes the real local-workspace connector (inventory/cards, resource-tool reads, persisted/restored node keys and kept/released outputs; the real movement scenario passes 32/32); tests are 367. Model-first interpretation (new tasks, in-session new questions, follow-ups, multi-task parts, query/retrieval, clarify, view-only and previous-selected zones), runtime replanning, node job polling, ready-level concurrency for the plan and triggered fallback closures, and China four-part area handling are implemented. Remaining: the chain planner's specialised shapes; workflow-internal fallback metadata and placement of steps downstream of a runtime alternative; answer-graph goal/provider/licence node parity; and the other gaps below; do not claim whole-pipeline parity yet. A follow-up (2026-12-20) makes the July 2026 Wuhan flood-exposure task resolve to the gazetteer's true Wuhan outline and 13 ADM3 districts, connects/aligns the Sentinel-1 mask, and plans and runs it; the seven Wuhan benchmark cases pass 7/7 at every stage.

Scope: the **server and domain layer** are ported to Rust (`gh-core`,
`gh-store`, `gh-api`, `gh-server`). The React frontend and the Python geonode
are untouched, and the wire format (cookie name, ids, ISO timestamps, error
envelopes) stays compatible with the TypeScript server.

Run: `npm run dev` (Rust by default; builds with cargo, starts nodes, API, Vite).
`npm run dev:ts` is the TypeScript reference. `scripts/dev-rust.sh` is a
compatibility wrapper for `dev.mjs`. On this machine the linker is broken
(`xcrun` / SDK); builds need the `-C linker=…ld-wrapper.sh` flags, which
`scripts/dev.mjs` adds when it finds the wrapper.

Tests: **367 passing** — 60 `gh-core`, 142 `gh-api` lib + 152 `gh-api` HTTP +
4, 7, 2 in the other suites. `cargo test --workspace` (re-run 2026-12-20).

## Catalogue and state migration

- Start-up imports each configured peer's catalogue in the background; the
  cache at `data/cache/<node>-catalog.json` is read first, live imports refresh
  it, and `POST /api/nodes/{id}/reload` forces a live import. The dev script and
  `deploy/geoharness.env.example` put the local GeoNodes in `GH_PEERS`.
- The importer skips the built-in GeoNodes' generic `skill` cards: importing
  them shadowed `gc:skill/uncertainty-note` and added 26 duplicate skills. With
  that fix the catalogue matches the TS server's.
- A state file written by the TypeScript server is loaded: `passwordHash`,
  `createdAt`, `userCards` are accepted, and missing seed cards are backfilled.
  Users, projects, settings, sessions were verified against one live store.
- `/api/health` reports real LLM availability, and `GH_NODES`/`GH_PEERS` node
  keys for the local nodes fall back to `GH_REGISTRY_KEY`.

## Ported

| Area | What is there |
| --- | --- |
| Accounts & sessions | register/login/logout, scrypt hashes, 14-day cookie, roles, admin user list, plan assignment (`PUT /api/users/{id}/plan`) |
| Projects | create/update/delete, members by name (owner/editor/viewer), "the last owner cannot leave" |
| Workspaces | cloud & local, one-shot connect token, lease by heartbeat, inventory → private cards, a connected computer as a GeoMCP node, lend hours, close (unregisters its node) |
| Cards | catalogue search, card detail, validity levels, user cards, uploads (GeoJSON / lon-lat CSV / GeoTIFF → data card), workflow cards saved from the canvas, pre-release sandbox, submit, movement policy, demo + preview |
| Local adapter | uploads and published results are read in-process, clipped to the request area, and written under the run (`read:<card>` check), as a step of their own and as a `card:` input. GeoTIFF uploads/results are inspected and cropped by `rasterio` through `scripts/raster_io.py`; their coverage is WGS84 and their port keeps the native CRS. |
| Cases | publish a successful run as a case, review → public, case task replay with slots (`s2.distance`), `/api/cases/{id}/task` |
| Planning | rules → gazetteer → model, follow-ups, corrections, composite questions, session memory, plan validation & repair |
| Execution | real GeoMCP calls, evidence per step, cached/reused steps, node registry incl. runtime nodes, manifest & report (json/md/html) |
| Runs | rerun, batch, publish-result, review, summary |
| Jobs | sweep, batch, board run, get, resume, cancel (honestly "false" when already finished) |
| Board | create/patch/claim/split, messages, coordinator/workers, plan versions, run, accept, merge/merge versions/report (a report from the parts' runs exists before a merge), regoal; run/accept and no-merge reports are covered end-to-end |
| Knowledge | catalogue graph, concepts, GeoKG bridges, entity/near/within, gazetteer place find/shape |
| Federation | nodes, health, import catalog, restore, broadcast; OGE / GGPG / GeoKG / AutoGIS via GeoMCP |
| Movement | policy per card and workspace file, read-only placement check over expanded loops and workflows, grants for "ask me" data, run preflight + placement on the data's node, runtime re-placement of alternative steps, in-place reads, kept restricted outputs, release grants and once-grant consumption; movement flows/in-place evidence in reports |
| Guests | check → join → extend/leave a node for one project, its cards visible only to that project; keys in the secrets directory, nodes/cards restored after a restart, expired stays removed/hidden |
| Settings | global settings, LLM provider keys (masked hints), project LLM settings, project-scoped keys — the project's own key, provider and model win for its own requests (`llm::with_project`; parse and plan pass the request's project) |
| Planner | deterministic chain planner over card ports: indicator and composite `ratio` / `change` / `score` (including change criteria) / `trend`, the flood-exposure align/overlay/zone chain, period-pinned data reads, loop groups, fallbacks, honest gap refusals, `maxAreaDeg2` and coverage-aware source choice; a model-first reading for new tasks, in-session new questions, follow-ups, multi-task parts, query/retrieval, clarify and view-only, previous-selected zones, rules-only question/search routing when no model is configured or the model fails, and answer GeoKG citations/discovery leads, validated against the catalogue, rules and gazetteer. Plan-only benchmark **30/30 discovery, 30/30 composability** (TS reference 24/30 each). Executor expands loops/gathers, selects planned fallbacks on failure, applies node checks/partial coverage and automatic acceptance, runs batch/sweep jobs off the request thread, long-polls node jobs, runtime-replans failed steps, runs every ready dependency level concurrently (authorized workspace-private cards included), runs fallback chains and validates cyclic fallback wiring, streams remote artifact downloads under per-read timeouts and retries them, serializes same-card reads and writes artifacts atomically. Answers use graph activation over cards/concepts/peer cases/GIS knowledge and cite case studies/papers with discovery leads, resource-directory hits and GeoKG geo-entity mentions. Phase-6 full `--run`: **29/29 execution, 29/29 acceptance**. Remaining: chain planner specialised shapes, workflow-internal fallback metadata and downstream placement after a runtime alternative, and answer-graph goal/provider/licence nodes; unverified workspace loans stay guarded |
| Node handoff | short-lived `/api/blob/{token}` links on inputs; `/artifact` fetch-back of a node's result files into the run folder; non-fatal transfer reporting |
| Registry / quotas | card submission, review and result cards write to the registry; runs/day + concurrent-job + project daily quota and the project owner's cloud storage (507) enforced |
| Execution inputs | `card:` inputs to an operator are read through the card's node (or the local adapter) and handed over as artifacts; the request bbox is expressed in the card's CRS (WGS84→UTM) and the CRS is kept through SDK import |

## Known gaps — stated, not hidden

1. **Planner/runtime parity beyond plan-only cases.** The plan-only benchmark is now at/above the TS
   reference (30/30 vs 24/30 each), and the chain planner covers ratio/change/trend/score chains, loops,
   fallbacks and honest gaps. Loop groups and failure-triggered fallbacks execute; node checks, automatic
   acceptance, async batch/sweep jobs, node job polling, runtime replanning, ready-level concurrency and
   level scheduling of triggered fallback closures are implemented. The phase-3 full `--run` is **29/29
   execution and 29/29 acceptance**. Phase 8 adds workflow expansion, re-placement of runtime alternatives,
   graph GeoKG answers, resource-directory/geo-entity hits and live peer-knowledge refresh. Still open: the
   chain planner's specialised shapes; workflow-internal fallback metadata; placement of downstream steps
   after a runtime alternative; and answer-graph goal/provider/licence node types. Unverified workspace
   loans stay on the guarded refusal path. Use `npm run dev:ts` where the general interpreter matters.
2. **AutoGIS** is a Python bridge (outside this crate): GeoMCP → `/v1/jobs`;
   platform data → AutoGIS goes through `/v1/datasets`, reading the step's local
   path or inline `preview.geojson` when the path is on the node's own disk.
   OGE data movement to OGE (upload) is still not implemented.
3. **Registry write and quota paths** are implemented but lack dedicated
   integration tests; the store migration was verified on one live store, not
   every historical shape.

## Import & reload timing (measured)

- Local import work is negligible: validating 672 GGPG cards took **39 ms**; the
  reload request now reports `ms` so the wait is attributable.
- The wait is the node's own catalogue call: GGPG `catalog.cards` (672 cards,
  1.48 MB) took **65 s**, `geo.describe` 20 s; a reload took 315 s once.
  `gh-data-01` reload took 317 ms. Nothing here makes a remote node faster.
- Cards imported before the CRS fix have no `crs` on their coverage/output;
  reload that node to refresh them.

## Notes for whoever continues

- `POST /api/runs/{id}/publish` here accepts `succeeded | accepted` (the TS
  server required `accepted`); the looser rule is deliberate but worth
  reconciling.
- Do not import the built-in nodes' generic `skill` cards (see "Catalogue and
  state migration"); they shadow the seed skill card.
- The Rust baseline has both plan-only and full benchmark runs; see `docs/DELIVERY.md`
  §7 and `docs/evidence/2026-12-20-phase8.md` for the phase-8 numbers and the
  comparison with the TypeScript reference.
- Card ids include a slash (`gc:data/…`) and must be percent-encoded in URLs;
  an unencoded slash falls through to the 501 fallback and looks like a missing
  feature.
- A `PoisonError` on the store used to take the whole server down after one
  panic; `SharedState::lock()` recovers. Two self-deadlocks (double lock in one
  handler) were found by hanging tests — the store guard must not be held while
  calling a function that locks it.
- Several routes unpack GeoMCP envelopes (`result.outputs.outputs`); the
  knowledge endpoints share one `geokg_call` helper for that.
