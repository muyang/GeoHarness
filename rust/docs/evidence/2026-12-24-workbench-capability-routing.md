# 2026-12-24 Workbench chatbox -> external capability nodes

## Scope

Added a pre-interpreter route in `/api/tasks/parse` so Workbench chat messages that
clearly ask for a configured external capability node are sent to that node
instead of the local planner:

- 240 Earth Satellite Observation (`satellite_external` / `satellite.chat`);
- 239 Geo-SDG (`sdg_239`, plus compatible `sdg_gateway`).

The router also sends a continuation hint from the previous answer, projects 240
image search results and 239 table cards into the chat answer, and reports missing
credentials explicitly as `agentUnavailable` with a Settings link.

## Behaviour verified

Cargo integration tests (mock nodes, real HTTP adapters):

- `workbench_chatbox_routes_satellite_search_to_240_and_keeps_its_conversation`
  - `查询2026年7月15日的高分卫星影像` calls 240, carries both auth headers, uses the
    study-area bbox and returns the compact recommendation card.
  - A date-only follow-up (`那2026年7月16日呢`) is routed from `lastAgent`, carries
    the previous 240 `conversationId`, and does not overwrite the AOI.
- `workbench_chatbox_routes_sdg_evaluation_to_239`
  - `墨西哥2024年SDG3得分多少？` selects `sdg.evaluate`, reaches the 239 `/query`
    path, and returns the unified answer with a `table` card.
- `workbench_chatbox_explains_a_satellite_capability_missing_its_credentials`
  - With no 240 node configured, the chat returns an `agentUnavailable` answer
    naming the satellite family and missing `appKey`/`ssoToken` instead of a
    generic local answer.

Unit tests cover primary triggers, local-task break-out, follow-up detection, and
projection of 240 recommendation metadata.

## Test results

- `cargo test --workspace`: **413 passed, 0 failed**
- `npm run typecheck`: passed
- `npm run build`: passed

## Live environment

The Workbench/router was not tested against a live 240 or AutoGIS service because
the running instance has no credentials for them:

- 239 Geo-SDG settings: no 239 Agent API Key / SSO Token saved in the main store;
- 240 Earth Satellite Observation settings: no external app key / SSO token saved;
- AutoGIS: `$HOME/.config/geonexus/autogis.token` is empty, and no AutoGIS bridge
  process is running/registered in the current dev launch.

No test credentials or SSO tokens were written into the main store. They must be
entered by an administrator under Settings → Network. The prior 239 live
integration evidence remains in
[`2026-12-24-sdg-direct-integration.md`](2026-12-24-sdg-direct-integration.md).
After the 240 configuration exists, the exact Workbench query above is the
acceptance check for that live path.

After restarting the main dev stack with the new build, the running app was
checked with the existing member session:

- `POST /api/tasks/parse` with `查询2026年7月15日的高分卫星影像` returns HTTP 200
  and `answer.agentUnavailable = { family: "satellite", missing: ["appKey",
  "ssoToken"] }`, without creating a task or calling an external service;
- the SDG query returns the equivalent `family: "sdg"` notice;
- `GET /api/agents` returns an empty list, and `GET /api/autogis/status` reports
  `reachable=false`, `token_configured=false`, `cards=0` in this workspace.

## Files

- `rust/crates/gh-api/src/chatbox_agents.rs`: router, triggers, context, response
  projection, missing-credential answer;
- `rust/crates/gh-api/src/lib.rs`: route before the existing chat interpreter;
- `rust/crates/gh-api/src/planner.rs`: expose the study-area fallback;
- `rust/crates/gh-api/tests/agents.rs`: three capability-routing integration tests;
- `web/src/lib/store.ts`: agent answer/card types;
- `web/src/pages/Workbench.tsx`: send `lastAgent`;
- `web/src/pages/workbench/Answer.tsx`: capability badge, 240 image list, SDG table,
  settings link;
- `web/src/i18n/{en,zh}.ts`: labels and the corrected AutoGIS missing-token text;
- `docs/agents/WORKBENCH_CAPABILITY_ROUTING.md`: behaviour and limitations.
