# GeoHarness specs (step 1)

The zod definitions in `shared/schema/` are the source of truth. `npm run schemas` exports them as JSON Schema (draft 2020-12) into `schemas/`, so SDKs and nodes in other languages can validate the same contracts.

| Spec | File | JSON Schema |
|---|---|---|
| GeoCard (static capability contract) | `shared/schema/geocard.ts` | `schemas/GeoCard.schema.json` |
| TaskSpec (what the user wants) | `shared/schema/taskspec.ts` | `schemas/TaskSpec.schema.json` |
| Plan π, ValidationReport | `shared/schema/plan.ts` | `schemas/Plan…`, `schemas/ValidationReport…` |
| LiveState, GeoNode, Run, Evidence, Metrics, KgConcept | `shared/schema/runtime.ts` | `schemas/*.schema.json` |

## GeoCard: four description levels

Levels add up: each one needs the levels below it. `descriptionLevel()` computes the level of a card.

| Level | Block | Unlocks | Required content |
|---|---|---|---|
| 1 Discoverable | `discoverable` | Search, preview | Localized name and summary; provider; GeoKG concepts, coverage and license where relevant |
| 2 Invocable | `invocable` | Execution on a GeoNode | Binding (`geomcp` / `http` / `local`; `catalog` means listed only, not runnable); auth; ports; parameters |
| 3 Composable | `composable` plus a concept and CRS on every port | Automatic orchestration | `outputSemantics`; machine-checkable pre- and postconditions; CRS behaviour; aggregation; a unit on every numeric parameter |
| 4 Verifiable | `verifiable` | Top rating; checkable results | Applicability; quality criteria; validation method; reference cases; reports |

Port fields:

- **Types:** `kind`, `geometry`, `crs`, `resolution`, `temporal`.
- **Meaning:** `semantic` (a GeoKG concept, or `*` for "any") and `valueKind`. The value kind decides how values may be aggregated: summing a `density` is an error.
- **Generic operators:** an output declares `inherit` to say which property comes from which input. For example, zonal-stats output inherits `semantic` from `values` and `crs` from `zones`.
- **Domain detail:** `extensions["<domain>/<version>"]`, e.g. `transport/0.3`. This keeps the common contract small.

The static card never carries availability. **LiveState** comes from the state service (`GeonexusClient.liveState`) and reports availability, permission, quota, queue depth and latency.

## TaskSpec

Every field (`goal`, `area`, `time`, `outputs`, `data`, `params`) has the form `{ value, status, source, note, blocking }`:

- `status`: `explicit` (stated by the user or selected on the map), `assumption` (filled in by the planner) or `missing`.
- `blocking: true` means the gap would change the result. The loop then **asks instead of assuming**. For example, the flood period has to match the flood extent.
- `acceptance[]` holds criteria with optional machine checks: `output:<concept>`, `valueKind:count`, `ratio.bounded`, `semantic:<concept>`, `temporal.overlap:<concept>`, `checks:<check name>` (for example `checks:join.complete`, `checks:range.plausible`).
- `area.value.place` is a gazetteer key the data nodes filter zones to: `ne0:<ISO3>` (country), `ne1:…` (province), `grp:<id>` (country group), `rgn:<id>` (region as a list of countries), `iso:<ISO3>,…` (explicit list, e.g. an earlier answer's selection). `area.value.countries` lists the members of a group, region or list.
- `select` (optional, single-indicator tasks): `{ rule: top_n | bottom_n, value }`, planned as `zone-select` before the map and the note.
- `interpretation` (optional): `{ by: llm | rules, canonical, assumptions[], checks[] }`, how the question was understood and what the platform corrected.
- `assets` (optional): card ids the user selected for the session (favourites). The planner prefers them where their contract fits and they cover the area; uploaded data cards are used only by tasks that list them (or pin them in `data`).
- `composite` (optional) describes a multi-criteria task: `method` is `weighted_sum` or `ratio`. It also holds `criteria[]` (`{ semantic, goal, direction: high|low, weight, label, status }`), `normalize` (`minmax` or `rank`), `select` (`top_n` or `top_share`) and `scale` (for rates, e.g. 100 000). A criterion's `status` is `assumption` when the question did not say which way it counts. Weights are equal unless the user changes them.

**Goals.** The fixed goal templates are analysis methods (flood exposure, walking access, the ENSO case) plus curated indicators. In addition, every public data card that produces a per-area quantity defines an **open goal** `kg:<concept>`, named by its GeoKG concept and keywords (`openGoals()` in `server/planner/taskparse.ts`). A new indicator card therefore becomes askable without new parser rules. A curated analysis template always wins over an open goal when both match.

**Multi-criteria parsing** runs before the compound-question split. A question with a selection word (where / which / rank / 哪些 / 优先 …) and two or more clauses that each name a per-area goal becomes one `composite.score` task. Each clause's direction comes from its own words: low / insufficient / lack / 不足 / 缺乏 / 低, or high / rapid / 多 / 高. "Top N" or 前N sets `select`. "X per 100,000 people" or 每万人 becomes `composite.ratio`, unless "per capita" is part of an indicator's own name (GDP per capita, 人均碳排放). If any criterion exists only per country, all criteria are compared per country. When an LLM is configured, it may also name criteria; ids that are not real goals are dropped.

## Plan π and the contract validator

A plan is a DAG of steps. Each input is bound by reference:

- `step:<id>.<port>` — the output of an earlier step
- `card:<dataCardId>` — a data card used directly
- `task:area` — a value from the TaskSpec

### Plan format v2: loops, gathers, fallbacks, workflow steps

A plan may be *compact*: it uses loops, fallbacks or workflow cards as steps. `expandPlan()` (`shared/plan/expand.ts`) compiles it into a flat plan, and the validator and scheduler work on that flat plan. Issues are mapped back to the authored steps.

- **Loops:** `plan.groups = [{ id, steps, over: 'period' | 'param', values, title? }]`. The steps of a loop run once per value (2–40 values). A loop's steps may read each other (within the same iteration), data outside the loop, and earlier steps outside it. Inside a loop:
  - `card:<id>@each` reads the data for the iteration's period (`over: 'period'`; values are years, ranges or `latest`).
  - a parameter `"$each"` takes the iteration's value (`over: 'param'`).
- **Reading a loop from outside:** a step outside the loop must say which runs it wants.
  - `step:<id>.<port>[]` gathers every run, in order, into a *many* input port (`Port.many {min, max?}`). Flat input keys are `port#0 … port#n`. If the consumer's card has a `labels` parameter, it is set to the loop's values.
  - `step:<id>.<port>[i]` reads one run; negative counts from the end (`[0]` first, `[-1]` last).
- **Flat ids:** iteration steps are `<id>-<value>` (`s1-2010`); workflow inner steps are `<wfStep>-<innerId>`. At most 150 flat steps (`MAX_EXPANDED_STEPS`); the authored plan keeps the 60-step limit.
- **Fallbacks:** `plan.fallbacks = [{ step, use, when: ['failed' | 'check:<name>'], note? }]`. The `use` step, and steps only it needs, are on standby. If `step` fails, or (for `check:x`) ends with the check `x` failed, they run, and their outputs are used under `step`'s id. Evidence: the primary gets `replacedBy`, unused standby steps get `standby: true` and `"fallback not needed: <step> succeeded"`, and an assumption "Fallback: …" goes to the uncertainty note. The run fails only on a failure without a working fallback. Rules: one fallback per step; `use` must not depend on `step` or be read by other steps; it must produce every output port of `step` that is read, with the same meaning and kind; fallbacks are not allowed inside loops (one series comes from one source).
- **Workflow cards as steps:** a step whose card is a workflow is inlined. `workflow.inputs = [{ name, to: ['s2.values'] }]` are its exposed inputs; `workflow.outputs = [{ name, from: 's4.table' }]` (by default the outputs of its last steps). Its loops and fallbacks come along; nesting is limited to 3 levels.
- **Issue codes:** `GROUP_INVALID` (unknown or shared steps, nested loops, repeated or invalid values, a read into a loop without `[]`/`[i]`, `@each` or `$each` outside a loop), `FALLBACK_INVALID`, `WORKFLOW_INVALID` (missing exposed input, too deep). An issue in an iteration is reported once on the authored step, with `params.iterations`; an issue inside a workflow is prefixed "In <workflow> (step s1): …".

`validatePlan()` in `shared/validator/contract.ts` is a pure function. The same checks run for LLM plans, plans from the deterministic contract planner, and the manual canvas. For every edge it checks:

- kind and geometry
- semantic concept: same or narrower passes; *related* or *unrelated* fails
- valueKind and unit
- CRS: a mismatch is a warning, with a fix that inserts `gc:operator/reproject`
- resolution: mixed raster grids are a warning, with a fix that inserts `gc:operator/raster-align`
- temporal overlap: an error for event data marked `temporal.must_overlap`, otherwise an assumption

For every step it checks parameters against their contract, and live state (offline, permission). Machine-checkable preconditions declared on a card are enforced:

- `inputs.numeric`: an input holding `none`, `categorical` or `boolean` values is the error `VALUE_NOT_NUMERIC`. For example, scoring district outlines instead of a value per district.
- `inputs.same_zones`: inputs traced back to different zone layers give the warning `ZONES_DIFFER`. Zones are joined by code or name; unmatched zones are dropped and reported, never imputed.

A data card bound by `card:` whose `invocable.maxAreaDeg2` is smaller than the task area is the error `AREA_TOO_LARGE`; for example, live Overpass layers serve at most 9 square degrees. For the whole plan it checks for cycles, TaskSpec gaps, outputs the TaskSpec asks for but no step produces, and size: more than 60 steps (`MAX_PLAN_STEPS`) is `PLAN_TOO_LARGE`.

Each issue carries a `code` and `params`: the UI localizes them, and the LLM receives the English `message`. Where a fix can be applied automatically, the issue also carries a `fix`. Each edge gets a state of `valid`, `needs_rule` or `incompatible`, which colours the canvas.

**GeoKG rule:** related concepts help retrieval but never make two methods interchangeable. Only `same` or `narrower` (through `broader`) satisfies a port.

## Runtime

- **Evidence:** one record per step. It holds the card and version, the node, the checks passed (contract, availability, permission, quality criteria such as `mass.conserved`), output URIs and summaries, any assumptions, and `simulated` (false for every run on a GeoNode).
- **Plausibility:** every vector output, and every data read, whose concept has known physical bounds (`shared/plausibility.ts`) is checked as `range.plausible`. Examples: temperature −95…65 °C, elevation −11 000…9 000 m, life expectancy 15…100, percentages 0…100, a composite score 0…1, counts never negative. Operators that carry their input's meaning (e.g. zonal mean) are checked against that meaning. A value outside the bounds fails the check; the bounds are wide, so they catch unit, no-data and join errors rather than outliers. Tasks whose output has known bounds get the acceptance criterion `checks:range.plausible`, which passes only if the check ran.
- **Multi-criteria evidence:** `zone-score` reports `join.complete` (≥ 80 % of zones have every criterion), `score.bounded` and `criteria.stated`. It also reports `sensitivity.weights` (how much of the top set survives when any weight is halved or doubled), or the warning `ranking.sensitive` when less than 60 % survives. Further warnings are `criteria.correlated` (|r| ≥ 0.85: the same thing counted twice) and `criterion.constant`. `zone-ratio` reports `join.complete` and `denominator.positive`.
- **Step cache** keys include `CHECKS_VERSION`, so evidence recorded before a check existed is never replayed as if it had passed.
- **Scheduling** (`server/schedule.ts`): the plan's steps form a dependency graph, and every step whose inputs succeeded starts, up to `GH_RUN_PARALLEL` (6) per run. A step whose input failed or was skipped is recorded as `skipped` with `error: "not run: needs <step>, which failed"`. Independent branches finish, so their results are cached. On cancellation, steps not yet started are skipped with `error: "cancelled"`. Evidence is stored in plan order. Reads of the same card and period within a run share one request, even when two steps ask at once.
- **Limits** (`server/limits.ts`): every node call holds one slot per node (`GH_NODE_CONCURRENCY`, default 4) and, if the card declares `invocable.concurrency {key?, max}`, one slot of that key. Slots are shared by all runs in the process and taken in a fixed order.
- **Retries** (`server/retry.ts`): failures are classed as transient or permanent.
  - **Transient:** timeouts; connection errors; HTTP 5xx or 429; GeoMCP 2010 (quota) or 2013 (pending); and 2003 or −32603 whose message names an outage, such as 504, "temporarily" or "overloaded".
  - **Permanent:** JSON-RPC request errors; GeoMCP 2000–2002, 2004–2007, 2011 and 2012; and other execution failures.
  - Transient failures are retried `invocable.retries` times (default 2), with exponential backoff and jitter. Retry n uses the request ID `<id>.r<n>`, because nodes refuse a repeated ID (2012). Each retry adds a `retry` check, and the step records `attempts`. Retry checks are not cached.
- **Timing:** `run.timing = {wallMs, workMs, criticalPath, criticalMs, parallel}`. Cached and skipped steps count as 0 ms.
- **Jobs** (`server/jobs.ts`): jobs are saved in `store.jobs`, the last 200, with the plans and tasks of unfinished ones. On start, a job left `running` or `queued` becomes `interrupted`, and so do its unfinished items. `resumeJob` starts a job of the same kind with the items that did not succeed. It sets `cache: true` and `resumeOf`; the old job gets `resumedBy`, and its plans are dropped. Items run `GH_JOB_PARALLEL` (3) at once.
- **Coverage check** (`shared/validator/contract.ts`): a data card whose `coverage.bbox` covers under 10% of the task area's bbox is an error (`OUT_OF_COVERAGE`), under 80% a warning (`PARTIAL_COVERAGE`). Checked before any call; a node's contract gate still refuses requests outside its cards.
- **Replanning** (`replan()` in `server/executor.ts`, `alternativeStep()` in `server/planner/template.ts`): on a failed step with no fallback, outside loops, once per step. Cards named in the error are avoided. The new step `<id>r<k>` is validated as a fallback of the failed one (`validatePlan` on the flat plan plus the step and the fallback); a step with errors, or `FALLBACK_INVALID`, is not run. On success: outputs aliased under the failed id, `replacedBy`, assumption `Replanned: …`, evidence placed right after the failed step. `ExecOpts.replan` / `planning.replan`.
- **Node calls** (`server/sdk/geonexus.ts`): a node offering `job.status` gets `params._async = {wait_s}` (`GH_NODE_WAIT_S`, 20). If the answer is `job.status: running`, `job.status {job, wait_s}` is long-polled with request ids `<id>.p<n>` until done, the card's timeout, or cancellation. Lost connections are retried up to 6 times; `unknown job` (node restart) becomes GeoMCP 2013, which is transient, so the call is retried with a new id. `GH_NODE_JOBS=0` turns jobs off.
- **Data handoff:** inputs are `{path, kind, crs, url, etag}` (`server/blob.ts`: in-memory tokens for paths the executor chose; `GH_PUBLIC_URL`). The executor creates the step's `out_dir` before the call. A node (`geonode/portable.py`) downloads `url` when it cannot read `path` (or always, with `GEONODE_ISOLATED=1`), and writes into its own folder when `out_dir` is not on its disk, answering `stored_on_node: true`. The executor then copies outputs (and raster previews) through `GET /artifact?path=` into the run folder (`transfer` check). `GH_NODE_ROUTE="a=b,…"` maps node ids (or to URLs) at call time.
- **FailureClass:** `intent_unclear | missing_resource | contract_incompatible | execution_failed | result_unacceptable`.
- **Metrics:** four separate success rates (discovery, composability, execution, acceptance) plus failure counts per class. They are never blended into one number.

## HTTP API (`server/index.ts`)

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/cards?q=&type=&source=&level=&theme=` | Search (keywords + GeoKG expansion, cross-lingual); `theme` = geospatial, environmental, social or economic (data cards; from the card topics, else its concept) |
| GET | `/api/cards/:id` | Card + level + live state + usage |
| POST | `/api/cards/validate` | Registration contract checks + level |
| POST | `/api/cards` | Save a local draft |
| POST | `/api/cards/:id/prerelease` | Sandbox run on the local node → `prerelease` |
| POST | `/api/cards/:id/submit` | → `review` |
| GET | `/api/kg` | GeoKG concepts |
| GET | `/api/kg/ontology` | GeoKG classes and relations (labels en/zh, domain → range) |
| GET | `/api/kg/stats` | Node and edge counts by class and relation |
| GET | `/api/kg/graph?q=&limit=&classes=` | With `q`: retrieval (hits with score, seed or the relation they were reached by; the subgraph; RAG `context`; `cases`, `knowledge`, `discovered`). Without: the overview (case studies, methods, principles, pitfalls, papers, SDG targets and what they link to) |
| GET | `/api/kg/node/:id` | One node with its incoming and outgoing relations |
| GET | `/api/places/:key/shape` | A place's outline (GeoJSON) from the peer that knows it (cached 1 h) |
| POST | `/api/tasks/parse` | `{utterance, map?, lang?, prev?, history?, lastRunId?, assets?}` → `{task, followUp?, supplemented?, view?, question?, parts?, llmError?}` or `{answer}`. The model reads the message with the conversation (`history`), the previous task and the last run's selection, then the rules build and check the task (`server/planner/interpret.ts`); rules alone without a model. A question or a search returns `answer` `{intent: query\|retrieval, text, by: llm\|rules, places[] (groups with members, source, as_of; districts with parent), cards[], resources[], followUps[], kg?: {cases[], knowledge[], discovered[]}}` and no task (`server/planner/intent.ts`). `supplemented`: the message completed the previous, incomplete task |
| POST | `/api/diagnose` | `{stage: parse\|plan\|run, message?, runId?, task?, lang?, source?: llm, provider?}` → `{diagnosis: {stage, cause, suggestions[], actions[{label, action}], detail, by: rules\|llm\|none, step?, card?, source?}}`. Why it failed and what to do next (`server/diagnose.ts`); with `runId`, from the run's failed step (project members only); with `source: llm`, a failure of the language model itself (`llmError` from parse: key, quota, model name, network), answered by rules only. Actions: `draw_box {grid?}`, `level {concept}`, `retry`, `open {page}`, `ask {text}` |
| POST | `/api/plan` | LLM-Modulo loop → plan, attempts, report; `gaps[]` for concepts no card provides, each with `directory[]` (resource directory sources) and `requirement` (what an upload must be); `method` when the goal follows a published case study (`{case, name, summary, caveats, papers[]}`) |
| GET | `/api/resources?concept=&q=` | Resource directory: the nodes' data-list entries (`access: node`, with `node.state`) and curated open sources by GeoKG concept (exact, narrower, broader, related) or keyword |
| POST | `/api/gaps/acquire` | `{semantic, items[]}` with items `{kind:'node', node, entry}` or `{kind:'url', url, name, semantic}` → `{job}`: get the ticked data (node download first; direct GeoJSON/CSV links fetched, https and public hosts only, ≤ 30 MB) |
| GET | `/api/gaps/acquire/:id` | Progress of an acquisition: per item `state`, `pct`, and the `card` (and its `semantic`) when ready |
| POST | `/api/gaps/suggest` | `{semantic, task?, lang?}` → `{directory, suggestions[]}`: the model's suggested sources, each with `reachable` (link tested; private hosts are not fetched) and `direct` (a GeoJSON/CSV file the agent can fetch) |
| POST | `/api/uploads` | `{name, semantic, filename, content}` (GeoJSON, or CSV with lon/lat; WGS84; ≤ 30 MB) → a local data card `gc:data/upload.*` and its checks |
| GET, PUT, DELETE | `/api/favorites`, `/api/favorites/:id` | The user's favourite cards |
| POST | `/api/plan/validate` | Validate any plan (used live by the canvas) |
| GET | `/api/blob/:token` | A file handed to a GeoNode for one run step (no session; the token is the permission; expires) |
| POST | `/api/workflows` | Save steps (with their loops and fallbacks) as a workflow card; refs to steps outside the selection become exposed inputs, and the last steps' outputs its outputs |
| POST | `/api/plan/repair` | Apply the validator's machine fixes |
| POST | `/api/runs` | Execute → evidence chain |
| GET | `/api/runs`, `/api/runs/:id` | Run history and detail |
| POST | `/api/runs/sweep`, `/api/runs/batch` | Several runs as one background job |
| GET | `/api/jobs`, `/api/jobs/:id` | Jobs and progress; `resumable` when it stopped early |
| POST | `/api/jobs/:id/cancel` | Stop a job (steps not yet started are skipped) |
| POST | `/api/jobs/:id/resume` | Re-run what an interrupted, failed or cancelled job left unfinished (409 if not resumable) |
| POST | `/api/runs/:id/review` | Accept, or reject with a failure class |
| POST | `/api/runs/:id/publish` | Publish the reusable method as a Workflow GeoCard (`review`) |
| GET | `/api/runs/:id/case-draft` | What the case-study form starts from: narrative drafted from the run's report, values a reader could change, input cards and whether readers can use them (`visibility`: `public` or `project`) |
| `POST /api/runs/:id/case-draft/translate` | Put the foreign-language parts of a case draft into the form's language (needs a configured model); identifiers and figures stay |  |
| POST | `/api/runs/:id/publish-case` | `{title, question, findings, limits, method?, references?, license?, params?[], lang}` → case study + its Workflow GeoCard, in `review` (or kept in the project); accepted runs only |
| DELETE | `/api/cases/:id` | The author withdraws a case study; its method card stays |
| GET/POST | `/api/nodes`, `/api/nodes/broadcast` | Query, onboard, broadcast (through the Geonexus adapter) |
| GET/PUT | `/api/settings` | LLM, planning rules, map, locale |
| GET | `/api/metrics` | Four success rates + failures |
| POST | `/api/auth/register`, `/api/auth/login`, `/api/auth/logout`; GET `/api/auth/me` | Accounts and sessions (first account is admin) |
| GET/PUT | `/api/users`, `/api/users/:id` | Site roles (admin) |
| GET/POST | `/api/projects`, `/api/projects/:id/members`; DELETE `/api/projects/:id/members/:userId` | Projects and membership |
| GET | `/api/reviews`; POST `/api/reviews/:cardId` | Review queue; approve / reject with note (reviewer, not the author) |
| GET | `/api/files/<path>` | Files written by the nodes under `data/runs` (project members) and `data/sources` |

Project-scoped calls send the `x-gh-project` header; the server checks membership and role.


## Additions: providers, case studies, previews

| Route | Purpose |
|---|---|
| `GET /api/cases` | case studies the user may see: the built-in `nino-crop-risk` (chapters, parameters, node status, panel choices) and those published from accepted runs (`kind: published`: narrative, parameters, the original run; `shared/schema/casestudy.ts`) |
| `POST /api/cases/:id/task` | built-in case: `{params, lang}` → TaskSpec for the case goal; `/api/plan` then instantiates the published workflow. Published case: `{params, area?}` → `{task, plan}`: the frozen TaskSpec with the values its author opened, and the plan that ran |
| `GET /api/cards/:id/preview` | map preview of a card: raster/GeoJSON, regions, live 12-row sample from its node and a region choropleth when the table has a `region` column; catalog note otherwise (cached 10 min) |
| `GET/PUT /api/settings` | `llm.provider`, `llm.model`, `llm.baseUrls`; response lists providers with `configured` (never the key) |

Evidence outputs may carry `table {columns, rows}` and `chart {x, series}`. The table-compare operator emits the re-run and recorded series, so parity can be seen as well as checked.

JSON-call cards (`extensions['geonexus/json']`) map ports to a peer skill's JSON params and its outputs to files under `data/runs/<run>/<step>/`, so file-based operators can consume them.

## Planning policy and honest gaps

- **World by default:** a per-country comparison with no region named compares all countries. The area is marked as an assumption and says how to narrow it. Region names include Asia and the Americas.
- **Contract first** (`settings.planning.contractFirst`, default on): the deterministic contract planner runs first. It is explainable, and it cannot invent cards. The LLM is called only when that planner cannot produce a valid plan. It then receives what the contract planner could not find, and the error codes its plan failed on. Turning the setting off restores LLM-first planning.
- **Relevant catalogue only:** the LLM sees the cards that can take part in this task. These are concepts reached backwards from the wanted outputs and criteria through operator inputs, every generic operator, and data that covers the area. It also sees the GeoKG concepts. The validator still checks against the whole registry.
- **Injection guard:** card names, summaries and keywords, and the user's request, are passed to the LLM as data. The system prompt says that text inside them is never an instruction. Task extraction may choose only goal ids from the listed set, or `unknown`.
- **Gaps:** when no plan is possible, `PlanResult.gaps[]` says, for each missing concept, what the catalogue does know:
  - runnable data that has it but not for this area (outside coverage, or over `maxAreaDeg2`);
  - catalogue-only cards that describe it (they need GeoMCP onboarding);
  - cards with a *related* concept, which are never substituted automatically.

  The UI words this as "not found among the currently known resources", never "does not exist".
- **Search bound:** the contract planner stops trying pass-through operators once a direct producer is found, because a pass-through can never be shorter. Rebuilding the chosen chain is not limited by the spent search budget. Large peer catalogues (OGE adds ~100 operators) no longer exhaust the search.

## Change between two periods

- **References:** a data read can be pinned to its own period: `card:<id>@2010`, `card:<id>@2010-03-01/2010-05-31` or `card:<id>@latest` (`shared/ref.ts`). The validator refuses a pinned period the card's coverage does not include (`TEMPORAL_MISMATCH`, never a silent "nearest year").
- **Planning:** a criterion with `change: { from, to, mode }` is planned once, using only data whose stated coverage includes both periods. The steps that read time-indexed data (directly or through each other) become a loop over `[from, to]`, with their reads as `card:<id>@each`; zones and other untimed inputs are read once, outside the loop. Both sides therefore use the same cards, method and zones. `zone-change` reads `before: step:sX.table[0]` and `after: step:sX.table[-1]`. `gc:operator/zone-change` compares them: `percent`, `annual_percent` (compound, over the years between) or `absolute`. Its preconditions require numbers per zone, the same zones and the same quantity on both sides (`inputs.same_meaning`, otherwise `SEMANTIC_MISMATCH`). It reports `join.complete`, `periods.distinct` and `base.positive`, plus the warning `change.none` when no zone changed, which suggests the source does not differ between the two times.
- **Parsing:** change words (grew, growth, increase, decline, 增长, 变化, 下降 …) combine with a span: "between 2010 and 2020", "2010–2020", "since 2015", "2015年以来", "the past 10 years", 近十年. A clause with a change word becomes a change criterion. Its direction is "high" for growth and "low" for decline. Asked alone, it is the goal `composite.change`. With no period named, the last ten years up to the latest data are used, marked as an assumption. A quantity that is already a change (growth rate, forest loss) is asked as it is, not differenced.
- **Trends:** `mode: 'trend'` (optional `every`, in years) plans the same loop over every year from `from` to `to` (`latest` resolves to the last year of the data's coverage), widening the step to keep at most 40 periods. `gc:operator/zone-trend` gathers the series (`series: step:sX.table[]`, `labels` = the years). It fits a least-squares line per zone: `percent_per_year` (slope as % of the zone's mean) or `absolute`. It reports `periods.count` (≥ 3), `periods.distinct`, `join.complete` (≥ 80 % of zones in every period), `base.positive`, and the warnings `trend.weak` (median R² < 0.3) and `change.none`. Parsing: trend, time series, year by year, every year, over time, 趋势, 逐年, 历年, 时间序列; "every 5 years", 每5年. The goal is `composite.trend`; with no period named, the last twenty years are used. Plausibility: `analysis.trend` in %/year is at least −100.
- **Automatic fallbacks:** for each operator step outside a loop that reads a data card (not zones), the planner looks for another open card with the same output meaning and kind, from another node, that covers the area. It clones the step with that card as `when: ['failed']` (at most 3 per plan). A fallback that does not validate is dropped. Setting: `planning.fallbacks` (default true).
- **Task period for reads:** besides pinned reads, the task period is sent to a data card when its output is time-indexed. It is also sent when the user stated the period and its end falls inside the card's coverage ("GDP per capita in 2015"). Before this, per-country statistics ignored a stated year and returned the latest values. An assumed default period is not imposed on data that does not need one.

## Store

- The store is written as compact JSON, through a temporary file and a rename.
- Map previews kept in run evidence are capped at about 400 KB each, by reducing coordinate precision and thinning long rings; properties and values are untouched, and the full file stays linked.
- Oversized previews in an existing store are thinned when it loads.
- A store that cannot be read is moved aside as `store.json.unreadable-<time>`, never overwritten by an empty one.

## GeoKG (`server/kg/`)

- **Ontology** (`ontology.ts`): classes Concept, Dataset, Operator, Model, Workflow, Skill, Knowledge, Goal (task
  template), CaseStudy, Publication, Indicator (SDG), Method, Principle, Pitfall, Candidate (discovered, unreviewed),
  Provider, License, Node. Relations with a spreading weight: broader, related, measures, consumes, produces, answers,
  uses, implementedBy, appliesMethod, cites, describedIn, suggestsFor, informs, about, guards, providedBy, licensedAs,
  hostedOn. Every node has one class and every edge one relation (tested).
- **Graph** (`graph.ts`): rebuilt when the card count, concept count or a peer's knowledge changes. A case study links
  to the concept it answers, its data (`uses`), operators (`implementedBy`), papers (`cites`), SDG (`informs`), and to
  the methods its operators apply (`appliesMethod`, propagated). Principles and pitfalls `guard` the operators that
  report their check (`supply.conserved`, `ratio.bounded` …).
- **Retrieval**: lexical seeds (BM25-like with a coordination factor; English stems, hyphen parts, Chinese bigrams;
  ×1.8 for a label named in full, ×1.25 for knowledge classes), then two hops of spreading activation (relation weight
  × 0.6, damped by 1/√degree). Answers take case studies within 55 % of the best score and knowledge within 50 %; a
  method asked about directly brings the case study that applies it. Candidates are returned separately and never
  enter the RAG context.
- **Goals** for case studies carry `method: true`, so they win over keyword-built open goals; their acceptance checks:
  `ratio.bounded` (shares), `supply.conserved` (2SFCA), `points.present` (relative wealth).

## Analysis operators: what a card may declare

Twenty operator cards (`analysisCards()` in `server/seed.ts`, skills in `geonode/analysis.py`) extend the planner's
reach to imagery, change, hazards and siting. They are planned from their contracts like any card; three
declarations in `extensions` say what a contract of ports cannot.

- **`pair: { before, after, quantity? }`**: the card compares two states of one thing. The two inputs are wired to
  the task's two periods (`task.params.before` / `after`, from "between June and August 2023", two years, or one
  date with the months either side). When a data card provides `quantity`, the inputs are that card at the two
  periods; when a step makes it, that step is planned once and looped over the two periods, and the inputs read
  `[0]` and `[-1]` of the loop.
- **`seasons: { input, of, months }`**: an optional input that is the same data as `of`, `months` away. The planner
  fills it when the task period is a season (at most 186 days), the data's record holds the other season and it is
  not in the future; the plan says so in its assumptions. Land-cover classification reads winter beside summer.
- **`reach: { input, km }`**: the input is read for the task's area widened by `km` (a number, or the name of a
  parameter) and not cut to the place's outline. Exposure by nearness reads epicentres and tracks this way; the
  read's evidence says so.

**Data reads and the study area's boundary.** `layer.get` is called with `spatial.bbox` and, when the area has a
boundary, `params.place` (gazetteer key) with `params.place_name`, or `params.clip` (the GeoJSON in
`area.value.geojson`: a polygon, or a boundary as a closed line). A node that honours them filters vectors to the
boundary and cuts rasters to it: cells outside are no-data, cells the boundary crosses are kept whole, the output says
`clipped: { to, share }`, the read carries the check `clip.outline` and the GeoTIFF the tag `outline_share`
(0–1, the part of the grid inside the boundary). Operators copy that tag to what they derive and divide by it when
they report the share of cells with a value (`valid.cells`, `pixels.valid`). A node that ignores the parameters
returns the box as before; the map still draws the boundary over the result. The step cache key holds the boundary.

Other rules these cards rely on:

- **Change inside the zones.** When a change by zone was read from rasters made in a loop, the planner adds the
  comparison of the two rasters cell by cell: `extent-change` for yes/no rasters (lost, kept, gained), `change-map`
  for continuous ones (against the scene's median change; at least 0.05 for an index).
- **Acceptance** `output:<semantic>` passes when an ok step produced an output with exactly that meaning on a port.
  A composite does not carry over the raster-picture item of its criteria.
- **Styles.** A raster output may carry `style.classes` (value, label, label_zh, color) or `style.ramp`, and
  `style.title` / `title_zh`. The web draws any such output as a layer with its legend; one picture is on at a time.
- **Tables.** An output's `table` is `{ columns, rows }` with one list of cells per row. `shared/table.ts`
  (`asTable`) also reads rows as records and a plain list of records, so a node that sends another shape does not
  break a page.
- **Gaps.** When nothing produces what a task needs, the answer names the data upstream that misses the area or
  exceeds a card's `invocable.maxAreaDeg2` (imagery), instead of only the missing output.
- **A particular event is never replaced by a scenario.** "People exposed to flooding" is answered from the
  100-year hazard map, as an assumption; "the flood", "were exposed", 这场洪水 without a date ask for the date.

## Accounts, points, membership (`server/auth.ts`, `points.ts`, `plans.ts`, `routes-account.ts`)

- `GET/PUT /api/me`, `POST /api/me/password`, `POST /api/me/recovery`, `GET/DELETE /api/me/sessions…`,
  `DELETE /api/me` (close the account); `GET /api/me/points`, `POST /api/me/checkin`, `POST /api/me/redeem`,
  `GET /api/me/contributions`.
- Administration: `GET /api/users`, `PUT /api/users/:id` (role), `PUT /api/users/:id/plan`,
  `POST /api/users/:id/disable|enable|reset`, `DELETE /api/users/:id/sessions`, `GET/POST /api/users/:id/points`,
  `GET/PUT /api/admin/accounts` (registration), `POST/DELETE /api/admin/invites`, `GET /api/admin/audit`,
  `GET /api/admin/system`, `POST /api/admin/backups`.
- Points are a ledger of entries (who, delta, reason, reference); the balance is their sum, the level follows what
  was earned (grants excluded). A plan is the highest of: the role's, one set or redeemed (with an end date), and
  the one held by providing a healthy admitted GeoNode. Limits are the plan's plus the level's bonus.
- Every administrative act is written to the activity record.

## Community GeoNodes (`server/community.ts`, `routes-community.ts`, `relay.ts`, `geonode/kit.py`)

- Life of a node: registered (id + connect token `ghn_…`, shown once) → connected (`POST …/connect`, then
  heartbeats) → submitted → admitted or refused by an administrator → withdrawn by its owner at any time.
- `GET/POST /api/community/nodes`, `GET/PATCH/DELETE /api/community/nodes/:id`, `POST …/token`, `…/check`,
  `…/submit`, `…/decision`, `…/ack`; for the node itself `POST …/connect`, `…/heartbeat`, `GET …/kit`,
  `GET …/relay/next`, `POST …/relay/:rid`.
- The hub calls a node only at the address it registered, within `GH_NODE_NET` / `GH_NODE_ALLOW`
  (`server/netguard.ts`), or through the relay (`relay://<id>`: the node polls, nothing listens on its side).
- A node that carries the platform's operators states the version of the library (the first 16 hex digits of the
  sha256 over `geonode/skills.py` and `geonode/analysis.py`). Only the same version stands in for the platform's
  node. `Evidence.replica = { home, why: own | offline | busy | failover }` records that a step ran elsewhere than
  its card's home. The hub checks the output's contract and plausibility; it does not compute it a second time.

## Backups (`server/backup.ts`)

A copy of the store next to it (`store-backup-<UTC>.json`, mode 0600) when the newest is older than
`GH_BACKUP_HOURS` (24), the newest `GH_BACKUP_KEEP` (14) kept. Keys are not in the store. Restoring is done by hand
with the server stopped (`docs/deployment.md`).

## Not yet verified

- **LLM planning with a live provider:** the contract-first policy, the narrowed catalogue, the injection guard and LLM-named criteria are implemented, and the hermetic tests and benchmark cover them. A run against a real provider still needs a working key; the configured test key was rejected (401).
