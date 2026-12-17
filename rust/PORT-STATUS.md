# GeoHarness Rust port — status

> **Status: experimental parallel rewrite — not part of the supported GeoHarness delivery.** The supported server is the TypeScript one in `server/` (see `docs/DELIVERY.md`). The Rust port passes its test suite and keeps wire compatibility, but the parity gaps below are open; do not deploy it as the main server until they are closed.

Scope: the **server and domain layer** are being ported to Rust (`gh-core`,
`gh-store`, `gh-api`, `gh-server`). The React frontend and the Python geonode
are untouched, and the wire format (cookie name, ids, ISO timestamps, error
envelopes) stays compatible with the TypeScript server.

Run: `scripts/dev-rust.sh` from `GeoHarness_Collab/` starts the API on 8787 and
Vite on 8188. On this machine the linker is broken (`xcrun` / SDK); builds need
the `-C linker=…ld-wrapper.sh -C link-arg=-syslibroot …` flags described in the
script's history.

Tests: **303 passing** — 60 `gh-core`, 107 `gh-api` lib + 123 `gh-api` HTTP +
4, 7, 2 in the other suites. `cargo test --workspace` (re-run 2026-12-16).

## Ported

| Area | What is there |
| --- | --- |
| Accounts & sessions | register/login/logout, scrypt hashes, 14-day cookie, roles, admin user list, plan assignment (`PUT /api/users/{id}/plan`) |
| Projects | create/update/delete, members by name (owner/editor/viewer), "the last owner cannot leave" |
| Workspaces | cloud & local, one-shot connect token, lease by heartbeat, inventory → private cards, a connected computer as a GeoMCP node, lend hours, close (unregisters its node) |
| Cards | catalogue search, card detail, validity levels, user cards, uploads (GeoJSON / lon-lat CSV → data card), workflow cards saved from the canvas, pre-release sandbox, submit, movement policy, demo + preview |
| Local adapter | uploads and published results are read in-process, clipped to the request area, and written under the run (`read:<card>` check) — both as a step of their own and as a `card:` input to an operator |
| Cases | publish a successful run as a case, review → public, case task replay with slots (`s2.distance`), `/api/cases/{id}/task` |
| Planning | rules → gazetteer → model, follow-ups, corrections, composite questions, session memory, plan validation & repair |
| Execution | real GeoMCP calls, evidence per step, cached/reused steps, node registry incl. runtime nodes, manifest & report (json/md/html) |
| Runs | rerun, batch, publish-result, review, summary |
| Jobs | sweep, batch, board run, get, resume, cancel (honestly "false" when already finished) |
| Board | create/patch/claim/split, messages, coordinator/workers, plan versions, run, accept, merge/merge versions/report, regoal |
| Knowledge | catalogue graph, concepts, GeoKG bridges, entity/near/within, gazetteer place find/shape |
| Federation | nodes, health, import catalog, restore, broadcast; OGE / GGPG / GeoKG / AutoGIS via GeoMCP |
| Movement | policy per card, grants for "ask me" data, placement check (what would move) |
| Guests | check → join → extend/leave a node for one project, its cards visible only to that project |
| Settings | global settings, LLM provider keys (masked hints), project LLM settings, project-scoped keys — the project's own key, provider and model win for its own requests (`llm::with_project`; parse and plan pass the request's project) |
| Execution inputs | `card:` inputs to an operator are read through the card's node (or the local adapter) and handed over as artifacts; the request bbox is expressed in the card's CRS (WGS84→UTM) and the CRS is kept through SDK import |

## Known gaps — stated, not hidden

1. **The local adapter reads GeoJSON only** and only in WGS84; a raster upload
   (or a result that is not GeoJSON) is still refused with a reason.
2. **Guest nodes are in memory** (endpoint + key registered at runtime) and do
   not survive a restart; the connector/py geonode re-registers itself.
3. **Placement approximations**: a `once` grant's use is not recorded by the
   checklist; a node's own restricted output decides "kept" by counting
   downstream references rather than the TS engine's consumer rule.
4. **Board report** only reports a merged version; the TS server can build one
   from the parts' runs without a merge.
5. **Board `run`/`accept`** are implemented but not covered end-to-end by tests:
   the fixture's plan does not validate against its task, so the run stops at
   "its plan has errors" before the executor.
6. **Quotas are reported, not enforced.** `/api/me/usage` shows plans and use;
   no `runsPerDay` enforcement anywhere.
7. **Registry submission** is not wired: pre-release/submit answer "no registry
   is configured in this deployment" instead of pretending.
8. **AutoGIS** is a Python bridge (outside this crate): GeoMCP → `/v1/jobs`;
   platform data → AutoGIS goes through `/v1/datasets`, reading the step's local
   path or inline `preview.geojson` when the path is on the node's own disk.
9. **Frontend fixes made along the way**: runs link in the sidebar, the
    labelled chat-restore button, the dev-only map handle, card-page guards for
    missing optional fields, result map framing.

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
- Card ids include a slash (`gc:data/…`) and must be percent-encoded in URLs;
  an unencoded slash falls through to the 501 fallback and looks like a missing
  feature.
- A `PoisonError` on the store used to take the whole server down after one
  panic; `SharedState::lock()` recovers. Two self-deadlocks (double lock in one
  handler) were found by hanging tests — the store guard must not be held while
  calling a function that locks it.
- Several routes unpack GeoMCP envelopes (`result.outputs.outputs`); the
  knowledge endpoints share one `geokg_call` helper for that.
