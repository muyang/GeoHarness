# 2026-12-24 Updated GeoKG node skills integration

## Scope

The updated GeoKG node at `http://100.83.183.86:9871` (node id `geokg`) now
exposes `kg.resolve`, `kg.context`, `kg.check`, `kg.changes`, `kg.supply`,
`kg.concept` and `kg.propose` in addition to the older `kg.stats`, `kg.search`,
`kg.entity`, `kg.graph`, `kg.within`, `kg.near` and `kg.link` skills. This change
integrates the planning skills into the Rust chat, planner and plan-review paths
and adds tests for them. It is Rust-only; cases, shared TaskSpec/Plan schemas and
the web client were not changed.

The main application's LLM quota was exhausted during this work. Complex tasks
were still parsed and planned by the contract template planner, and chat answers
fell back to `by: "rules"`. The new `kg.context` enrichment is therefore visible
in the rules answer and was not dependent on a model; the `plan_llm` prompt
injection was exercised against a mock model. No real LLM call was made.

## Node observations (2026-12-24)

Direct probes used the per-node key from `~/.config/geonexus/geokg.key` through
the `x-api-key` header. The key was never printed or copied into the repository.

```text
GET  http://100.83.183.86:9871/health
-> {"status":"ok","node":"geokg","protocol":"geomcp","version":"1.0.0", ...}

POST /geomcp  geo.health
-> node=geokg, protocol=geomcp, version=1.0.0

POST /geomcp  geo.describe
-> 14 skills: kg.stats, kg.search, kg.entity, kg.graph, kg.within, kg.near,
   kg.link, kg.resolve, kg.concept, kg.supply, kg.context, kg.check,
   kg.changes, kg.propose
-> 12 geocards

POST /geomcp  geo.execute kg.context {"text": "population exposure to flood in Wuhan","lang":"en"}
-> query, outputs, places, concepts, parameters, cautions, methods, cases,
   related, guide, conflicts, unmatched, omitted, packs, dataset
-> dataset 2026.12.3
-> packs: geokg.agriculture@0.1.0, geokg.analysis@0.1.0, geokg.disaster@0.1.0,
   geokg.ecology@0.1.0, geokg.energy@0.1.0, geokg.health@0.1.0,
   geokg.hydromet@0.1.0, geokg.imagery@0.1.0, geokg.planning@0.1.0,
   geokg.realestate@0.1.0, geokg.transport@0.1.0  (11 packs)
-> guide is {id, name, body}; methods carry needs/produces/implemented_by/source;
   cautions carry rule/severity/name/text/source

POST /geomcp  geo.execute kg.context {} (missing text)
-> JSON-RPC 2004: required input(s): ['text']

POST /geomcp  geo.execute kg.resolve {"q":"武汉"}
-> query, status, mentions[{text,at,status,total,candidates[...]}], unmatched
-> the two candidates are admin2.CHN.1791243 (AdminRegion) and place.1791247
   (Place), with keys (wikidata/geonames/gb_t_2260), path, population, point

POST /geomcp  geo.execute kg.resolve {"q":"Where is Zzlandia?"}
-> status "unknown", mentions [], unmatched ["Zzlandia"]

POST /geomcp  geo.execute kg.check {"text":"population exposure to flood in Wuhan",
  "steps":[...],"inputs":["hazard.extent","population.count"],
  "outputs":["population.exposed_count"],"countries":["CHN"]}
-> findings[{rule,kind,severity,steps,name,message,sources,status,pack}],
   counts{info,warning,error}, packs, dataset 2026.12.3
-> severities observed in probes: info and error; the skill description states
   that unreviewed rules warn and never rate as errors
```

The node's `kg.context` output object contains a field called `outputs` (the
concept ids the text asked for). The wrapper therefore unwraps the execute
envelope once and must not recursively unwrap an inner `outputs` key.

## What was integrated

| Area | Files |
| --- | --- |
| Fail-open skill wrappers (`kg.resolve`, `kg.context`, `kg.check`) | `rust/crates/gh-api/src/geokg_skills.rs` (new) |
| Chat place/concept resolution and answer knowledge | `rust/crates/gh-api/src/intent.rs` |
| LLM planner prompt guidance | `rust/crates/gh-api/src/plan_llm.rs` |
| Review-side advisory check | `rust/crates/gh-api/src/review.rs` |
| Tests | `rust/crates/gh-api/tests/geokg_skills.rs` (new), unit tests in the four modules |
| Module/handler wiring | `rust/crates/gh-api/src/lib.rs` (owned by the coordinating agent) |

Design points:

- **Fail-open and bounded.** Every new call has a short wait (3 s resolve, 4 s
  context/check), caps the input text (1500 chars), the number of items and the
  emitted strings, and returns `None` (or a stable `available: false` check
  object) when the node is absent, old or down. No call can panic on unexpected
  output shapes.
- **Only explicitly configured nodes receive the new skills.** The built-in
  default peers point at a shared deployment. The new calls run only when
  `GH_PEERS` names `geokg`, `GH_NODES` includes it, or `GEOKG_NODE_URL` is set.
  This keeps tests and processes that rely only on the default peers from
  sending chat text to that node. The existing `kg.link` path keeps its old
  default-peer behaviour, so older deployments are unaffected.
- **Chat.** `kg.resolve` replaces `kg.link` as the first choice for mentions;
  place and concept candidates both become the answer's existing `hits` shape
  (`from: "geokg"`), and concept ids are real geo-entities (`kg.entity` resolves
  `flood.exposure`). If `kg.resolve` is unavailable (old node, no node, error),
  the old `kg.link` call still runs, and `kg.context` is skipped for that turn,
  so a dead node costs one wait, not three. `kg.context` (guide, methods,
  cautions, cases, related principles) is added to the model's answer facts and,
  when present, to the rules answer under "GeoKG knowledge (advisory)". Simple
  place-only questions get an empty context and are unchanged.
- **Planner.** When a model is available, `plan_llm` asks `kg.context` for the
  task (utterance, goal, area, time, output concept ids and countries) and adds
  the compact field guidance, methods, cautions and cases to the system prompt
  as advisory text; the card catalogue and validator rules remain authoritative.
  With no model, the contract planner runs unchanged.
- **Review.** `review::review_with_geokg` is `review::review` plus
  `readiness.geokgCheck`. The check is marked `advisory: true` and carries
  `available`, `dataset`, `packs`, `counts.{info,warning,error}` and bounded
  `findings` (`severity`, `rule`, `kind`, `name`, `text`, `steps`, `step`,
  `sources`, `status`, `pack`). It never changes `verdict`, `counts` or
  `keyIssues`: a warning from an unreviewed GeoKG rule is not a failed
  acceptance criterion. Without an explicitly configured node the field is
  omitted, so the review response is unchanged.

## Wiring (coordinating agent, `lib.rs`)

`lib.rs` gained `pub mod geokg_skills;` and the review paths call the async
wrapper:

```rust
// review_plan_endpoint (POST /api/plan/review)
let readiness = readiness::review_with_geokg(&store, &task, &plan, Some(&user)).await;

// plan_task (POST /api/plan)
let reviewed = readiness::review_with_geokg(&store, &task, &plan, Some(&user)).await;

// reproduce_case (case replay returns its own plan view)
view["readiness"] = readiness::review_with_geokg(store, task, &plan, user).await;
```

`reproduce_case` became async to await the check. No other wiring is required:
the module declaration is the only change needed for the chat and planner
integrations to compile. The HTTP-level test
`the_plan_endpoints_attach_the_geokg_check_to_the_readiness_response` covers the
`/api/plan` and `/api/plan/review` wiring.

## Verification

Run on 2026-12-24 with `DEVELOPER_DIR=/Volumes/mac/Library/Developer/CommandLineTools`:

```text
cargo test -p gh-api --lib geokg_skills
  9 passed; 0 failed

cargo test -p gh-api --lib
  175 passed; 0 failed

cargo test -p gh-api --test geokg_skills
  10 passed; 0 failed
```

Test coverage added:

- unit tests for string clipping, bounded node output, localized `{en, zh}`
  fields, finding normalization, advisory/unavailable shapes, context rendering
  and budget, task/concept/country extraction, prompt guidance and `kg.resolve`
  mention conversion;
- integration tests against an in-process GeoMCP mock node (no real GeoKG node)
  for `kg.resolve` places and concepts, `kg.context` request parameters and
  output, chat answer shape with and without the node, fail-open when the node
  is down, the advisory `readiness.geokgCheck` attachment without a verdict
  change, the `/api/plan` and `/api/plan/review` responses carrying the field
  for a complex task produced by the contract planner, and the LLM planner
  prompt receiving `kg.context` guidance through a mock model.

The existing complete `gh-api` suite was run after the change; see the final
workspace run for the exact counts: after the case-package integration the
full `cargo test --workspace` passes **443 tests, 0 failed**.

## Operational notes

- No credentials were written to the repository; tests and examples use an
  in-process mock.
- `data/store.json` was not read or modified.
- The main dev server was not restarted and the running app state was not
  changed.
- The node's `kg.changes`/`kg.supply`/`kg.concept`/`kg.propose` skills were
  verified in `geo.describe` but are not called by this change.
