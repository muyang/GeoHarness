# 2026-12-24 solution-case/3 Workbench and marketplace integration

## Scope

The user supplied the `case-package-skill-zh-2026.12.23` template and the
`.138` reference site, and asked to optimise GeoHarness Workbench (TaskSpec,
canvas, results and reports) and the marketplace's **Cases & solutions**
entry around the `solution-case/3` package format, then test the updated GeoKG
node with complex chatbox tasks. Choices confirmed with the user:

- full story/bench reader for the 3.1 page grammar;
- use the packaged 3.1 examples plus GeoHarness-native cases for acceptance;
- integrate the new GeoKG skills and test them, not only report on them.

The case reader is a native React implementation on the GeoHarness design
system, not an embedded copy of the 9001/minified preview bundle. The two
packaged 3.1 examples are installed as published packages in
`data/case-packages/`:

- `case-ndwi-water-extraction` (Landsat 8 NDWI; reproduces on OGE);
- `case-oge-tdt-building-seg` (building segmentation; this deployment has no
  `tdt_building_seg` card, and the plan reports that instead of substituting a
  different model).

## What was added

### Backend

- `rust/crates/gh-api/src/case_packages.rs` (new): package discovery under
  `GH_CASE_PACKAGES_DIR` (default `data/case-packages`), package assets read
  through the confined `/api/cases/:id/file/{*path}`, the 3.1 story payload,
  a TaskSpec built from the manifest/recipe/baseline, and the recipe-to-plan
  adapter.
- `GET /api/cases/:id/story` and `GET /api/cases/:id/file/{*path}` in
  `rust/crates/gh-api/src/lib.rs`; packages are now included in `/api/cases`
  with `kind: "package"` beside run-published workflow cards.
- The recipe adapter maps an OGE recipe graph to GeoHarness cards by the card's
  OGE operator/product extension instead of a hand-maintained id table. It
  omits platform-only Geometry/export steps as explicit plan assumptions,
  drops a clip whose geometry cannot be supplied, converts data nodes to
  `card:<id>@<recorded period>` reads, applies bench overrides, and preserves
  canvas positions.
- A case TaskSpec now has a real field shape (`goal`, `area`, `time`, `outputs`,
  `data`, `params` are TaskSpec fields), `caseId` is carried into the plan,
  results and report, and `Plan.origin`/`PlanResult.planner` accept `case`.
- `reproduce_case` returns a full PlanResult (plan, validation, attempts,
  readiness) instead of the old loose `{checks, ready}` shape. The case-created
  run report carries a `case` block with title, package id, schema version,
  baseline summary and trust.
- `request_temporal` in the Rust executor accepts the pinned
  `YYYY-MM-DD/YYYY-MM-DD` form, so case data reads actually request the
  recorded period.
- A single recorded day is widened by one day for the data read only (the
  TaskSpec keeps the recorded day). OGE's scene index dates
  `LC08_L1TP_119039_20210114` on the following UTC day; the read window now
  finds the scene. The assumption is recorded in the plan.
- The OGE bridge (`geonode/oge.py`) gives the Landsat 8/9 product cards their
  mission archive range (Landsat 8 from 2013-02-11, Landsat 9 from 2021-10-31)
  and pads exact-day scene searches, so a recorded historical scene passes the
  card contract. Without this the case was rejected as outside the card's
  advertised 2023–2024 range.
- The OGE operator dispatcher accepts both executor parameter shapes (nested
  TypeScript `params` and flat Rust parameters), so the bench's band selection
  reaches the operator.
- When an OGE reference is a final result, the Rust executor now calls
  `oge.export` (reference-time materialisation) instead of leaving only a lazy
  expression in evidence. If OGE accepts the job but has not yet produced a
  file, the output keeps OGE's "run accepted" summary and the response/script
  paths; the async status endpoint is not polled to completion.
- The contract checker keeps a case-replay temporal mismatch as a warning (the
  product catalogue can advertise a different window than the archived scene a
  case records) while fresh, non-case tasks still fail it.

### Frontend

- `web/src/pages/CaseStory.tsx` with `#/story/:id[/:chapter]`, routing in
  `App.tsx`; `Marketplace` shows a **Case packages** section above the card
  grid, with read-story and open-bench actions.
- `web/src/components/case/`: the story provider (dataset loading, cache keys
  that include resolved selector-dependent paths), standard story blocks
  (text/markdown, selectors, rerun panel and baseline figures, figures,
  tables, checks, share, files, images, tree, ranking, bars, scatter, line,
  record, map), and a grid decoder/colouriser. The case map uses MapLibre
  through the existing `MapView`, including a satellite basemap option, vector
  and choropleth layers, compact grids rendered as local raster images, and a
  layer list with baseline/rerun states.
- `Rerun` loads the recipe parameters into a TaskSpec and plan and opens the
  Workbench, where the existing canvas, run, results and report UI are used.
  The story keeps the recorded baseline and clearly marks unrunner datasets
  (reproduce artifacts) rather than fabricating values.
- The Workbench shows `案例配方 / Case recipe` for the case goal (rather than
  the internal id `case`), labels case-package plans, links back to the story,
  and shows a clear message when the recipe needs a missing card.
- The report inspector shows the case and its baseline provenance.

### GeoKG

The updated skills integration is documented in
`docs/evidence/2026-12-24-geokg-updated-integration.md`. In this round the
`kg.context` budget was also fixed: the node treats `max_chars` as an omission
budget and dropped a 2,979-character field guide at 1,600–3,000; the wrapper
now requests 4,000 and applies its own small render budget locally.

## Verification (2026-12-24)

Build / static checks:

```text
npx tsc --noEmit                -> clean
npm run build                   -> built (vite, 183 modules)
cargo check -p gh-api           -> ok
```

Tests:

```text
cargo test -p gh-api --lib                       -> 178 passed
cargo test -p gh-api --test geokg_skills         -> 10 passed
cargo test -p gh-api --test http                 -> 155 passed
cargo test -p gh-api --lib case_packages         -> 6 passed (included above)
cargo test --workspace                           -> 444 passed, 0 failed
```

HTTP integration coverage added for a solution-case/3 package: listing, story
payload, package file serving, TaskSpec construction and the package directory
confinement; lib tests cover the recipe graph mapping (data pinning, platform
step omission, operator parameters, positions) and package task fields.

Live checks on the running dev stack (Rust API :8787, web :8188, OGE :8793,
GeoKG remote):

```text
GET  /api/cases
     -> case-ndwi-water-extraction (package, 3.1, bench)
        case-oge-tdt-building-seg (package, 3.1, bench)
GET  /api/cases/case-ndwi-water-extraction/story -> 3.1 manifest/story/recipe/baseline
GET  /api/cases/case-ndwi-water-extraction/file/data/grids/ndwi.bin -> 200, 235,008 bytes
POST /api/cases/case-ndwi-water-extraction/task
POST /api/plan
     -> planner "case", plan steps n_float + n_ndwi
     -> data read card:gc:data/oge.lc08-c02-l1@2021-01-14/2021-01-15
     -> validator ok; readiness includes geokgCheck
POST /api/runs (project p_a209e4b5)
     -> status succeeded in 51.8 s
     -> OGE script datetime 2021-01-14..2021-01-15, bands B3/B5 passed to ndwi
     -> OGE export accepted: final output is a lazy reference with response/script paths
     -> report JSON has case.id, case.baseline, case.title, method, citations and assumptions
POST /api/plan for case-oge-tdt-building-seg
     -> status failed, notice case_recipe_unavailable,
        "case recipe node n_seg uses tdt_building_seg, which this GeoHarness has no card for"
```

UI checks with a headless Chrome session on the running app:

- the NDWI story loaded its grid and AOI layers (no stuck loading states),
  hero (17.1%, −0.134), baseline, parameter panel, limitations and footer;
- the building story loaded the 113-feature baseline, the rerun figures table,
  the min-area parameter and the limitation text;
- clicking *加载到工作台复现* navigated to `#/workbench` with TaskSpec fields,
  the two-step plan, canvas nodes, readiness, and no JS exceptions;
- `#/cases` showed the package section with both packages and their actions.

GeoKG live complex task check:

```text
POST /api/tasks/parse "Which Wuhan districts have high population density but low bus coverage? Top 3"
     -> goal composite.score, two criteria, area Wuhan, no model (quota exhausted)
POST /api/plan
     -> status ok, steps s1..s10 (zonal density, walk-service-area, coverage-ratio,
        zone-score, zone-select, choropleth, uncertainty note + alternatives)
     -> readiness.geokgCheck available, dataset 2026.12.3, advisory info finding
        geokg.planning:pitfall.missing_factors_bias_the_score
POST /api/tasks/parse "洪水暴露分析在 GeoKG 里是怎样定义的？"
     -> rules question/query answer with flood.exposure GeoKG hit and
        "GeoKG 知识（供参考）" field guide (guide retained after the budget fix)
```

## Known limits

- The story reader implements the commonly used 3.0/3.1 blocks, not the whole
  schema. `unit_panel`, `radar`, `ridge`, `heatmap`, `tiles`, image recolour/
  band ramps, 3D and some selected-unit/selector-driven behaviours are shown as
  unsupported rather than faked. Metric pickers and cross-chart selection are
  not implemented yet.
- The 3.1 bench re-run is launched in the GeoHarness Workbench rather than
  executed and compared inside the story page. `reproduce` artifact datasets
  are therefore reported as not recorded; the Workbench/report is where the run
  and its evidence live.
- OGE's export runs asynchronously. The Rust materialiser calls `oge.export`
  and records acceptance, but does not wait for or download a finished GeoTIFF;
  the NDWI result remains a lazy reference plus the compiled script/response.
  The NDWI run's OGE task (`getState` -> `running`) was still running at the
  time of this note.
- The building-seg 3.1 example cannot run in this deployment because the
  `tdt_building_seg` OGE operator/card is absent; the story and plan report that
  honestly.

## 2026-12-25 restart smoke test

The dev stack was stopped and started again on 2026-12-25 (`npm run dev`,
API :8787, web :8188, OGE :8793, built after the previous commits):

- `GET /api/cases` returned both packages; NDWI story JSON and package files
  were served; the `gc:data/oge.lc08-c02-l1` card advertised
  `2013-02-11…2026-12-24`.
- The NDWI case plan validated (`n_float` + `n_ndwi`, readiness present) and a
  new run `run_494fb74e` finished **succeeded in 18.3 s**. Its OGE script used
  `2021-01-14…2021-01-15` with `CoverageCollection.mosaic -> toFloat -> NDWI`;
  the report carried the case title and baseline.
- The marketplace and NDWI story rendered in headless Chrome (grid and AOI
  layers loaded, no stuck loading states, no JS errors).
- At the same time the remote GeoKG/GGPG hosts were unreachable, so the GeoKG
  `kg.check` returned `available: false` and the plan/review endpoints needed
  the reachability preflight documented in the GeoKG note.
- A live `/api/tasks/parse` smoke call initially hung because
  `places::gazetteer_node` probes peers through `node::capabilities`, whose
  direct SDK client also had no connect timeout while the GGPG host was
  unreachable. After the node preflight was applied to the direct clients too,
  the simple question returned in **10.6 s** with `llmError` (the configured
  Qwen quota is exhausted) and `placeError` (no reachable gazetteer); the
  goal still came from the rules. The complex question returned in **11.3 s**
  using the Central Wuhan study-area fallback for its two-criteria composite;
  `POST /api/plan` validated it in **2.1 s**, and the run finished
  **succeeded in 35.3 s** (steps s8/s10 replaced failed s1/s3 through runtime
  replanning). `readiness.geokgCheck.available` was `false` throughout.
