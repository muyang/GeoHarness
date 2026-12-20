# Acceptance readiness review: the July 2026 Wuhan flood question (2026-12-20)

Question: `2026 年 7 月武汉洪水中，各区县有多少人口暴露？`

This follow-up does not alter the flood chain. It adds a review that every plan now carries,
so the workbench can answer the general questions a result is held to: is there an event
record, is the method defensible, and do the data fit the task? The review is advisory to the
contract plan: the plan can still be inspected and run for exploration, but it is no longer
presented as acceptance-ready when the review says otherwise.

The measured result for this question is **not acceptance-ready**. That is the correct outcome
with the data currently connected: the flood card covers about 1.7% of the requested Wuhan
bounding box, the only population source ends in 2020, and there is no independently validated
full-Wuhan flood footprint. The review links to the ways those gaps can be filled.

## What the review returns

| Part | Result for this plan |
| --- | --- |
| Verdict | `not_ready` — 1 fail, 6 warnings, 3 passes (10 review points) |
| Event | **found**: 7 public official/news records (2026-07-07 to 2026-07-22), plus 1 event-related data card. The event occurrence is documented; the footprint is `derived_only`. |
| Method | `warn`: scientific warn, reproducibility warn, economy pass, credibility warn |
| Data | `fail`: space fail, time warn, resolution pass, source pass, quality warn |
| Remediations | Full-area flood extent (`hazard.extent`, raster) and event-period population (`population.count`, raster), each with directory sources and an upload control |
| Evidence | [`wuhan-readiness-2026-12-20.json`](wuhan-readiness-2026-12-20.json) (full plan response and review) |

### Event record retrieval

The platform previously had no event-record retrieval for this task; its peer knowledge and
GeoKG search returned no event record. The new review searches:

1. a curated public event-record registry (`rust/crates/gh-api/src/event_records.json`);
2. the visible data catalogue for event-specific data cards;
3. peer case studies; and
4. the resource directory for candidate event sources.

The registry now contains seven public records for July 2026 in Wuhan. Retrieved 2026-12-20:

- 武汉市人民政府门户网站（来源：长江日报），《昨晚骤雨急袭全城响应：降雨不停 我们不撤！》，2026-07-07 — <https://www.wuhan.gov.cn/sy/whyw/202607/t20260707_2817462.shtml>
- 武汉市人民政府门户网站（来源：长江日报），《长江汉口站已达设防水位，今12时武汉启动防汛四级应急响应》，2026-07-08 — <https://www.wuhan.gov.cn/sy/whyw/202607/t20260708_2818446.shtml>
- Xinhua, “Water level in Wuhan section of Yangtze River rises obviously due to heavy rainfall”, 2026-07-09 — <http://english.news.cn/20260709/fb3a9c0ad30c4ee3af26dcd477236e22/c.html>
- 新华网，《长江武汉汉口站水位超设防水位》，2026-07-09 — <https://www.xinhuanet.com/photo/20260709/b832513b528a4530b3c2ef92e8ac9308/c.html>
- 湖北省气象局，《【汛期一线】跟随三个镜头，看湖北全力应对强降雨天气》，2026-07-09 — <https://hb.cma.gov.cn/xwzx/qxyw/202607/t20260709_7914046.html>
- 武汉市人民政府门户网站（来源：人民网），《武汉全力应对强降雨天气 守护农业生产安全》，2026-07-12 — <https://www.wuhan.gov.cn/sy/kwh/202607/t20260712_2819786.shtml>
- 国家应急广播网，《湖北省武汉市发布暴雨红色预警》，2026-07-22 — <http://www.cneb.gov.cn/yjxx/hsyj/20260722/t20260722_527723522.html>

The event-specific data card is `gc:data/s1-flood-mask` (derived from Sentinel-1). It is not an
independent flood-extent record, and the review labels it as derived. It also lists event
catalogues that could supply further evidence (Copernicus EMS rapid mapping, GDACS, Copernicus
Data Space, HDX, and the historical Global Flood Database) and explicitly states that those
external catalogues were **not queried online**: only the platform's curated registry and
visible catalogue/knowledge were searched. An unregistered event therefore reports "not found"
together with these sources; it is not reported as "does not exist".

### Method review

The matched GIS knowledge entries are exposure overlay, zonal statistics, counts-vs-density,
mass conservation, resampling, temporal alignment, no-data, modelled data, MAUP and the
count-choropleth pitfall. The method reference is Rentschler, Salhab & Jafino (2022),
*Nature Communications* 13:3527, doi:10.1038/s41467-022-30727-4.

- **Scientific validity — warn.** The chain matches documented methods; the 10 m boolean mask
  is fraction-aligned to the 100 m population grid and counts are summed. There is no published
  case exactly matching this task. More importantly, coverage is incomplete and no-data can be
  read as zero, so the answer cannot support a full-Wuhan claim. Mapping raw counts as a
  choropleth is also flagged.
- **Reproducibility — warn.** Operator cards, inputs and parameters are explicit; the execution
  evidence records the resolved card versions. The population input is read as `@latest`; a
  future rerun can resolve a newer vintage. The review recommends pinning the year.
- **Economy — pass.** Five steps, three data cards and two raster inputs; no loops or fallback
  branches; the plan uses already-connected data. Run time and transfer were not measured by
  the plan itself.
- **Credibility — warn.** Seven public records support the event. The only event footprint is a
  derived product with no independent validation; there is no exact published method precedent.
  The event card declares accuracy ≥ 0.9 but has no validation report or reference case, and
  its applicability excludes vegetation and dense urban cores. WorldPop is a model, and its
  urban-core accuracy is limited.

### Data-fit review

| Check | Result | Finding |
| --- | --- | --- |
| Space | **fail** | The hazard card and the local population card cover only about **1.7%** of the requested Wuhan bbox (bbox comparison). Cells outside are unknown, not zero. The five outer districts have no flood cells. |
| Time | warn | Hazard coverage matches July 2026. Population coverage ends **2020-12-31** and the plan reads `@latest`; this is six years before the event. |
| Resolution | pass | Hazard is 10 m and population 100 m; the plan contains a raster alignment step using `fraction`. |
| Source | pass | All three inputs declare a provider and a licence. |
| Quality | warn | Sentinel-1 is a derived product and has declared accuracy criteria without a validation report; WorldPop is modelled; district vintages vary by source. |

The input-level review also records per-card issues and gives the remediation UI direct access
to the source directory. For this plan:

- `hazard.extent` → candidates CEMS, GDACS, Copernicus Data Space and HDX (historical GFD is
  excluded for 2026); requirement: raster, 武汉, bbox [113.6967, 29.9731, 115.0769, 31.3622],
  2026-07-01..2026-07-31.
- `population.count` → candidates WorldPop, GHS-POP/GHSL and HDX; requirement: raster, 武汉,
  the same bbox and period.
- Both can be uploaded through the existing upload control. Re-planning after an upload
  recomputes the review.

### Workbench integration

- `POST /api/plan` attaches `readiness` and, when a published case matches, `method`.
- `POST /api/plan/review` re-reviews an existing or hand-edited plan without generating a new
  one. The workbench uses it to hydrate plans saved before this feature and plans edited on
  the canvas.
- The task card shows the review open when it is not acceptance-ready; the card footer no
  longer says "Ready" in that case. The canvas inspector shows a compact summary. The results
  pane shows the compact summary above the result.
- The report endpoint carries the review and the plan assumptions, adds the review summary
  and decisive issues to the report caveats, and renders the assumptions in Markdown; the
  standalone HTML inherits that.
- User and workspace-private cards are filtered by caller before they can appear in a review.

## Verification

| Check | Result |
| --- | --- |
| `cargo test --workspace` | **372 passed** (60 + 146 + 153 + 4 + 7 + 2) |
| `pnpm test` | **138 passed** |
| `pnpm typecheck` | passed |
| `pnpm build` | passed (Vite production bundle) |
| Final `/api/plan` (rules path) | `planned`; readiness `not_ready`; event found with 7 public records + 1 dataset; data space `fail` |
| `POST /api/plan/review` | returned the same verdict for a saved plan without replanning |
| Final run after the review change | `run_3d577a93`: `succeeded`, automatic acceptance 4/4, 13 districts; report carries the review, both plan assumptions and the review caveats |
| Live app | `npm run dev` started; API on 127.0.0.1:8787, web on 127.0.0.1:8188 |

New tests:

- `review::tests::a_flood_event_plan_is_reviewed_before_it_can_be_accepted`
- `review::tests::a_population_question_does_not_invent_an_event_record_requirement`
- `review::tests::event_records_do_not_leak_to_another_place`
- `answer_kg::tests::method_for_returns_the_case_papers_and_matched_methods`
- HTTP `a_plan_carries_the_acceptance_readiness_review` (also refreshes it through `/api/plan/review`)

The 30-case benchmark was not re-run for this follow-up: the review is attached after planning
and does not change plan discovery, composability, execution or automatic acceptance. The
previous phase-8 benchmark results and the seven-case Wuhan follow-up remain the latest
benchmark evidence. Qwen's token-plan quota is still exhausted, so this run used the rules path.

## Limits of this change

- This review is implemented in the supported Rust server and React web app; the TypeScript
  reference server has not been changed.
- The event registry is curated, not live web search. External event catalogues are listed for
  checking but are not queried by the server. Adding live catalogue retrieval (for example
  GDACS/CEMS) is a next step.
- The review checks declared metadata and the plan's contracts; it is not an independent
  scientific validation of a data product or a replacement for reviewer judgement.
- The final run still succeeded with its 13 districts and automatic 4-of-4 acceptance
  (`run_3d577a93`). "Acceptance-ready" here is the new review, separate from the task's
  automatic checks. The result should be read as an exploratory central-Wuhan exposure
  calculation, not a full-Wuhan estimate.
