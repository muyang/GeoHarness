# GeoHarness delivery baseline

Date: 2026-12-17. Repository: `GeoHarness_Collab` (the active line; SDK 1.2.0). This note records the decision
that makes a delivery possible, what was verified, what was not, and what remains before an external
production hand-over.

## 1. Decision: one supported server

**The TypeScript API in `server/` + the React app is the supported implementation.** It is what `npm run dev`
starts, what the README documents, and what the frontend is tested against.

The Rust port under `rust/` remains an **experimental parallel rewrite** (303 tests passing, wire-compatible)
and is not part of the supported delivery. Its nine open parity gaps are listed in `rust/PORT-STATUS.md`
(quota enforcement, registry submission, persistent guest nodes, raster local adapter, placement
approximations, board report/re-run coverage, AutoGIS outside the crate, …). Closing those is a separate
project; mixing two servers in one hand-over would make behaviour and bugs ambiguous.

The older `/Volumes/mac/Users/mac/Repos/GeoHarness` copy is a 1.1.4 snapshot with a smaller feature set (no expert
skills); treat it as historical. This repository is the delivery baseline.

## 2. Delivery scope

**In scope (the supported stack):**

- accounts, sessions, site roles; projects, members, project roles, project-scoped LLM settings and quotas;
- natural-language questions → intent (question / search / computation) → TaskSpec → contract-first plan
  (LLM proposal and validation fallback) → multi-node execution → evidence, checks, timing, acceptance;
- runs: step cache, retries, loops, fallbacks, run-time replanning, parallel steps, jobs/batch/sweep, resume,
  manifest, reports (HTML/MD/JSON), result publication;
- collaboration: cloud/local workspaces and local connector, guest GeoNodes, team board (split, claim, run,
  accept, merge, report), cases and reproduction, review and publishing;
- federation: local registry + gh-data-01 + gh-compute-01, GGPG catalogue, GeoKG, OGE catalogue and
  execution (OGE account required), node management (health, disable, reload, remove/restore);
- operations: health endpoint, node list, run/job records, persistent store, file links for nodes, backups
  (manual), reference systemd/Nginx files in `deploy/`.

**Out of scope / known limitations (documented, not hidden):**

- **OGE data movement**: OGE operators read OGE data only. Uploading local or GGPG layers to OGE needs
  OGE's upload API and an account; this is not implemented. OGE *execution* works once an account is set
  (Settings → OGE); without an account, steps validate and compile but do not run.
- **Scientific validity**: the platform records evidence, input/output digests, acceptance checks and
  uncertainty notes; it does not certify the scientific correctness of a result. That remains a human
  judgement.
- **Network-dependent peers**: GGPG/GeoKG/Nino are external and can be unreachable; the catalogue may come
  from cache, but fallback/replanning tests need a quick peer and can fail with a timeout. A delivery
  environment must provide the peers it promises.
- **Open registration**: any visitor who can reach `/api/auth/register` can create an account (the first
  account is admin; no invite/admin-create endpoint). For internet-facing deployments, restrict the
  registration path at the reverse proxy or network, or front the app with an SSO gateway.
- **Single-node operations**: JSON-file store (`data/store.json`), local runs/workspaces, no multi-replica
  store, no automated backups, no built-in metrics/tracing stack. The reference units and runbook cover a
  single host; high availability is not part of this delivery.
- **Rust port**: experimental, see §1.
- **Performance**: some node catalogue loads are slow (GGPG's 672 cards: its `catalog.cards` took ~65 s from
  the test host; a reload once took ~5 min). No load/soak test has been run for this delivery.

## 3. Verification on 2026-12-17

Environment used: Node v22.22.1, Python 3.12.9, a `.venv` with `geonexus-core 1.2.0` + `geonexus-sdk 1.2.0`
(+ pillow) linked to the host's SDK environment, local GeoNodes started by the repo (`npm run nodes`),
the TypeScript API on `127.0.0.1:8787`, LLM provider Qwen (configured through Settings), GGPG reachable
(fetch from Node occasionally times out), OGE bridge reachable.

| Check | Result |
| --- | --- |
| `npm run typecheck` | passed |
| `npx vite build` | passed (web bundle in `dist/`, 2.1 MB) |
| `npm test` (full, nodes + venv + LLM configured) | **137 tests: 134 pass, 3 fail, 0 skipped** (654 s) |
| the 3 failures re-run individually | **all pass** (2 executor fallback/replanning tests; 1 interpretation test) |
| `cargo test --workspace` (Rust port, not supported) | 303 pass |
| benchmark (no execution): 30 complex tasks | see below |

The three intermittent failures are order/timing-sensitive during the full parallel run:
`a fallback guarded on a check…`, `replanning at run time…` (both depend on the GGPG peer answering fast
enough to supply an alternative source) and `the model restates…` (an interpretation check). Each passes
when run alone after the same environment setup. They are recorded as an **open test-stability risk**, not
as passing baseline: a release gate should provision the peers and either make these tests hermetic or run
the suite serially for the affected files.

For reference, the same suite without the GeoHarness nodes, venv and peers was 104 pass / 7 fail / 26 skip;
those failures were environment gates (`CARD_UNAVAILABLE`, `.venv/bin/python` missing, GGPG unreachable).

### Benchmark

Command:

```bash
GH_BENCH_URL=http://127.0.0.1:8787 GH_BENCH_USER=… GH_BENCH_PASSWORD=… npm run bench -- [case ids]
```

30 cases cover discovery, composability and (with `--run`) execution and acceptance. This run was made
**without `--run`** (planning only): the output below reports discovery and composability; the four-rate
baseline requires the execution run in a prepared network window.

Result (2026-12-17, plan-only run, 30 cases):

- **discovery 24/30**; **composability 24/30**; execution and acceptance were **not measured** (no `--run`).
- six cases did not reach both rates:
  - `mcda-wuhan-transit` — found the cards, its plan failed validation with `OUT_OF_COVERAGE` (twice);
  - `mcda-wuhan-transit-zh` — missing `zone-score`, `coverage-ratio`; `needs_input`;
  - `mcda-growth-transit` — missing `zone-change`, `zone-score`, `walk-service-area`; `needs_input`;
  - `trend-kenya-pop` (loop of 21+ years expected) and `trend-zh-kenya` (loop of 5+ expected) — no loop was
    built, WorldPop trend cards missing; `needs_input`;
  - `fallback-wuhan` — no fallback planned (WorldPop alternatives missing; GGPG peer fetches were timing
    out during this window);
  - `gap-tanzania-drc-hospitals` — the refusal was accepted (composability true) but the expected gap
    discovery check was false (`goal composite.score`); keep this in mind when interpreting the 24/30.
- The raw JSON is `docs/evidence/bench-2026-12-17.json`. These are plan-only results on a single environment
  where GGPG fetches occasionally timed out while the cached 672 cards were used; they are a starting
  baseline, not evidence that all complex questions work or run.

Execution/acceptance spot-check (same environment, `--run`, three cases):

- `change-zh-wuhan` and `rate-hospitals-wuhan` both ran and passed every automatic acceptance check
  (2/2 execution, 2/2 acceptance; the ratio case discovered one card less, 1/2 discovery);
- `wuhan-followup` was discovered and planned but its execution failed (`fetch failed`; a replanned step was
  rejected `OUT_OF_COVERAGE`), i.e. 0/1 execution and acceptance in this network window.

This is a spot-check of the execution path, **not** the four-rate suite baseline: 27 cases were not executed.
`docs/evidence/bench-2026-12-17-exec-local.json` and `bench-2026-12-17-exec-followup.json` hold those rows.

The raw result JSON is written by the script under `data/bench/<timestamp>.json` (runtime data, not
committed). It should be copied to a delivery record together with the environment (peer URLs, provider,
model) before being quoted.

## 4. Reproduce the baseline

1. Prepare the environment as in README → Setup (Node 22, Python 3.12, SDK 1.2.0 core + SDK, pillow, study-area
   data). Start the dev stack with a bindable host: `HOST=127.0.0.1 npm run dev`; wait for
   `http://127.0.0.1:8787/api/health` and the registry at `:8790`.
2. Configure settings: at least one LLM provider (Settings → LLM, or the provider environment variable);
   optional OGE account; optional `GH_PEERS` for external nodes. Confirm `GET /api/health` shows the
   adapter and `llm: true`.
3. Verify: `npm run typecheck`, `npm test`, `npx vite build`.
4. Run `npm run bench -- --run` in a quiet window and preserve `data/bench/*.json` with the provider/model
   and peer state. The script prints the four rates and writes the per-case rows.
5. Register a pilot account/project (the first account becomes admin), create a team project, and walk the
   acceptance checklist in §5.

## 5. Acceptance checklist for a pilot

- [ ] `GET /api/health` returns `ok: true`; registry is reachable; LLM is configured (or the pilot accepts
      rules-only planning and says so).
- [ ] `GET /api/nodes` lists the local nodes as healthy; the GeoNode management page can reload a peer.
- [ ] A question in natural language produces a task, a validated plan, and a run with evidence; a report
      and manifest open from Runs.
- [ ] A local workspace can be connected and its file appears as a private card; a cloud workspace works.
- [ ] A case can be reproduced; a result can be published and reviewed by a second account.
- [ ] A team task can be created, split by place and claimed by another member; its run can be accepted;
      a merge and report can be produced (the `scripts/collab-scenario.mjs` script covers this flow, 42
      checks).
- [ ] An admin can disable/remove a peer and restore it; nodes remain loopback-only.
- [ ] Backups of `data/` and the secrets files have been taken and a restore has been tried once.
- [ ] The pilot owner knows the out-of-scope list in §2 and agrees to it.

## 6. Residual work before external production

1. Fix the three order-sensitive tests (or provide a hermetic peer fixture) and make the full suite a
   green gate.
2. Run the 30-case benchmark **with `--run`** in a stable network window; store the four rates and
   per-case rows as the release baseline.
3. Decide whether OGE data movement is in the product: if yes, design the upload flow together with the
   OGE account/API owner; if no, keep the limitation in the UI and contract text.
4. Harden operations: restrict registration, automate backups, add metric/log shipping, set up TLS and
   network access rules, and document key rotation.
5. Remove or archive the experimental Rust port from the delivery branch once it is no longer intentionally
   maintained; or plan the parity work (its gaps are in `rust/PORT-STATUS.md`).
6. Add a CI job that provisions the GeoNodes, the SDK venv and the test peers, then runs tests + typecheck
   + build + benchmark.
