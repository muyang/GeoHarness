# 2026-12-24 Geo-SDG 239 direct dual-credential integration and capability mirror

## Scope

Replaced the sidecar-dependent 239 path with a native direct integration:

- `X-API-Key: <239 Agent API Key>` plus
  `Authorization: Bearer <138 SSO bearer token>` (currently 24h TTL);
- an in-process `sdg_239` Agent adapter for `/api/agent/chat` and `/api/agent/query`;
- a whitelisted `/api/sdg/*` mirror of the documented 239 Agent and workbench APIs;
- admin-managed SSO token acquisition through the 239 SSO authorization popup and
  write-only credential storage in Settings → Network.

The legacy sidecar remains in `rust/crates/gh-sdg-gateway`; its upstream now also
supports `SDG_UPSTREAM_API_KEY` + `SDG_UPSTREAM_BEARER_TOKEN`.

## Authentication and token flow

- The authorization page is `{239}/agent-sso-token.html?origin={GeoHarness origin}`.
  The browser signs in through 138 SSO, 239 posts a `sdg:agent-sso-token` message
  back to the opener, and the Settings → Network card validates the message origin
  and popup window.
- The card fills the token field and shows its expiry; the admin clicks save to
  persist. The UI clears the password field after saving and displays the stored
  token expiry and 138 identity.
- Non-secret endpoint configuration goes to `agent-slots.json` beside the state
  file; API keys, bearer tokens, expiry and identity metadata go to
  `$GH_SECRETS_DIR/agent-node-credentials.json` (0600). No secret is returned by
  APIs or written into `store.json`.
- GeoHarness registers `/api/sdg/*` with the existing user-cookie or
  `X-GH-Integration-Key` authentication. `user-memory`, `reports.generated` and
  `auth.status` require an admin user or service key because all calls use the
  single admin-authorized 138 identity.

## Native Agent and capability calls

- `sdg_239` composes 239 `/api/agent/orchestrate`, `/api/agent/query`,
  `/api/agent/chat`, `/api/kb/ask` and `/api/web/answer` in-process using the
  gateway crate's new direct client. Health uses `/api/agent/status`.
- `GET /api/sdg/capabilities` lists 22 operations. The mirror covers Agent query,
  orchestrate, chat and status; LLM status/chat; web answer; auth status;
  evaluation score/summary; analysis; vendor evaluation charts; spatial catalog,
  render and snapshot; KB ask/graph/doc; compatibility overview/country;
  user-memory; and generated reports.
- Paths, methods and query strings mirror 239. Upstream 4xx/5xx responses are
  preserved except 239 401/403, which becomes `502 SDG_AUTH_REQUIRED` with a
  prompt to refresh the SSO token.

## Real 239 verification

On 2026-12-24 a real 138 SSO login issued a 86400-second 239 token. The following
were exercised from an isolated GeoHarness instance:

- Settings → Network save + health probe: reachable;
- `POST /api/agent/chat` for Mexico 2024 SDG3: returned a unified table card
  (`tool=database.summary`, score 73.7);
- `/api/sdg/eval/score`, `eval/summary`, `analysis/run` (trend),
  `vendor/eval-charts`: 200 with indicator/analysis/chart data;
- `kb/ask`, `kb/doc`, `kb/graph`: 200 (graph returned a valid empty neighborhood
  for the sample query);
- `compat/overview`, `compat/country/MEX`: 200;
- `spatial/catalog/targets`: 200; `spatial/render` for MEX 15.4.2/2020 returned a
  WMS tile in ~11s; `spatial/snapshot` returned an artifact URL;
- `llm/status`, `auth/status`, `user-memory`, `reports/generated`, `llm/chat`,
  `agent/status`, `agent/query`, `agent/orchestrate`, `agent/chat`,
  `web/answer`: 200;
- headless browser Settings page with the active 239 SSO session: the popup
  returned a fresh token, the form displayed it and the new expiry, saving updated
  the stored expiry and the card stayed healthy.

The live run used the local test credentials supplied with the reference document;
no API key, password or SSO token from that document is present in this repository.

## Automated verification

```text
cargo test --workspace
  406 passed; 0 failed

npm run typecheck   # passed
npm run build       # passed
```

New and updated tests:

- `gh-api` library: capability whitelist/path traversal and admin-only protections;
- `gh-api` integration `sdg.rs`: direct credential headers, query forwarding,
  raw capability mirror, error mapping, service-key access and
  missing-configuration errors;
- `agents.rs` (updated): SDG settings require both credentials, persist token expiry/user
  metadata, work with a real 239-shaped mock, and preserve credentials when
  overriding an environment node.

## Limits

- One admin-managed 138 SSO identity; per-GeoHarness-user tokens are not
  implemented.
- Token refresh is manual through the popup (about every 24 hours); no silent
  server-side refresh.
- The `/api/sdg/*` mirror exposes backend capabilities and chart options, not a
  rebuilt 239 browser workbench (Explore sessions, workflow cards and UI rendering
  remain 239-side).
