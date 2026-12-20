# Fix: the July 2026 Wuhan flood-exposure question (2026-12-20)

Question: `2026 年 7 月武汉洪水中，各区县有多少人口暴露？`

## Before

- `/tasks/parse` returned goal `flood.exposure` but area `{name: "Central Wuhan", bbox: [114.2, 30.5, 114.4, 30.66]}`, status `explicit`, source `user`, with no `place`. The Rust rules parser had a special branch that forced every non-indicator task mentioning Wuhan to the central study area. Because the area was explicit, the request handler never asked the gazetteer, and the map had no place outline to draw.
- The flood template was not handled by the contract planner. The generic builder picked `gc:operator/exposure-overlay`, connected only its `population` input and left the required `hazard` input open. Its binding loop and its final unconnected-port audit both reported that input, which is why the UI showed the same message twice.

## What changed

- **Named places are resolved.** The parser now hard-wires the study area only when the request says "study area" / "研究区". Other named places are left at status `assumption` and the request handler calls `places::fill_area`. For this question the gazetteer returns `osm:R3076268`, the true Wuhan outline (`bbox [113.6967, 29.9731, 115.0769, 31.3622]`, `MultiPolygon`) and the zone level becomes `admin.boundary.l3`.
- **Flood exposure has a contract chain.** It composes `gc:operator/raster-align` (the Sentinel-1 boolean mask to the population grid, `method: fraction`), `gc:operator/exposure-overlay`, `gc:operator/zonal-stats`, `gc:operator/choropleth` and `gc:skill/uncertainty-note`. If no hazard or population source covers the area, it returns an honest `MISSING_RESOURCE` gap instead of a plan with an open input.
- **Reporting zones are true Wuhan districts.** The zones input is `gc:data/ggpg.gb-adm3`; the run returned 13 ADM3 features whose parent is 武汉市, not the central study area's local district card.
- **Population has its own period.** WorldPop ends in 2020 while the flood mask is July 2026. The plan pins the population read to `@latest`, so the node is not asked for 2026 population cells. The population grid is selected against the hazard's coverage: the available mask is Central Wuhan only, so the 100 m Central Wuhan WorldPop grid is used (aligning it to a global grid gave 98.26% NoData and failed).
- **The plan states its limits.** The generated plan carries two assumptions: population is the latest available (2020), and the available flood mask covers only part of the requested area. The latter is why the five outer districts have no flood cells and show `0`; that is a data coverage limit, not a claim that nobody there was exposed.
- **Generic plans no longer duplicate missing-input errors** and optional ports are not reported as missing.

## Verification

| Check | Result |
| --- | --- |
| `cargo test --workspace` | **367 passed** (60 + 142 + 152 + 4 + 7 + 2) |
| `/tasks/parse` | true Wuhan `place`, bbox, and `admin.boundary.l3` |
| `/api/places/osm%3AR3076268/shape` | `FeatureCollection` with a `MultiPolygon` |
| `/plan` | `planned`, report `ok: true`, five connected steps |
| `/runs` (real nodes) | `succeeded`, automatic acceptance 4/4, 13 districts |
| Wuhan benchmark cases after the fix | **7/7** discovery, composability, execution and acceptance (`bench-rust-2026-12-20-wuhan-fix.json`; the seven cases that name Wuhan) |

The full plan and run record is in `wuhan-flood-exposure-2026-12-20.json`. The configured Qwen endpoint still reports its token-plan quota exhausted, so the rules path produced this task. The full 30-case benchmark was not re-run for this follow-up; the seven cases that name Wuhan were, and the other benchmark cases are not touched by this parser branch.

## New tests

- `planner::tests::a_named_wuhan_flood_defers_its_area_to_the_gazetteer`
- `planner::tests::a_flood_exposure_plan_connects_and_aligns_its_hazard_mask`
- `planner::tests::a_generic_planner_reports_a_missing_required_input_once`
- `places::tests::a_named_wuhan_flood_uses_the_gazetteer_outline`
