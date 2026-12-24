# 2026-12-23 Settings page configuration for SDG and satellite agents

> **Updated 2026-12-24:** The Geo-SDG card now configures a direct `sdg_239`
> integration with a 239 Agent API Key and a short-lived SSO token acquired
> through the SSO138 popup, and `/api/sdg/*` exposes the workbench APIs. See
> [`2026-12-24-sdg-direct-integration.md`](2026-12-24-sdg-direct-integration.md).
> The SDG sidecar-specific statements below are the 2026-12-23 baseline.

## Scope

Added admin-editable configuration cards for the two external agent systems on
`Settings → Network` (`http://127.0.0.1:8188/#/network`):

- **Geo-SDG evaluation system (239)**: gateway endpoint + Integration API key;
- **Earth-satellite observation service (240)**: base URL, `agentId`, external app
  key, and SSO bearer token.

The forms follow the OGE/AutoGIS pattern: signed-in users can view connection status;
only admins can save or remove configuration; credential fields are write-only.

## Backend

- New authenticated routes:
  - `GET /api/agent/config/{sdg|satellite}`
  - `PUT /api/agent/config/{sdg|satellite}` (admin)
  - `DELETE /api/agent/config/{sdg|satellite}` (admin)
- Non-secret endpoint/agent-id configuration is stored in `agent-slots.json` beside
  the state file (0600); API keys and bearer tokens are stored separately in
  `~/.config/geoharness/agent-node-credentials.json` (or `$GH_SECRETS_DIR`), mode
  0600. Secret values never appear in `store.json` or API responses. Saving an
  integration therefore does not rewrite the 229 MB main state file.
- The settings entries use fixed node ids `sdg-239` and `sat-240`, merged after
  environment-configured nodes so a saved setting overrides the same id. Removing a
  saved setting reverts to the environment node, if one exists. When an environment
  node is first adopted by the settings page, its existing credential is copied into
  the 0600 credential file instead of being lost.
- The admin forms require both required credentials for the relevant integration:
  SDG needs an API key; satellite needs an app key and an SSO bearer token. An empty
  credential input preserves the current stored value, allowing URL changes without
  re-entering the secrets.
- The background health loop now reloads agent nodes on every interval, so a node
  added through the settings page is picked up without restarting the API. Saving or
  deleting configuration clears the cached health for that node.

## UI

- New `AgentIntegrationConfig` component, rendered as two sections after OGE/AutoGIS
  on the Network settings page.
- Shows reachability, URL, configured credential flags, configuration source
  (`settings page` / `environment`), and a manual re-check.
- Supports save, remove, and manual credential updates. Keys/tokens are type=password
  inputs and are cleared after a successful save.
- English and Chinese strings added.

## Verification

2026-12-23:

```text
cargo test --workspace
  401 passed; 0 failed

npm run typecheck   # passed
npm run build       # Vite production build passed
```

New Rust integration tests:

- admin can save SDG configuration, credentials persist in a 0600 file, remain absent
  from `store.json`, and survive reloading the state/app; member save returns 403;
- satellite save maps both credentials to the upstream mock request headers;
- environment-configured `sdg-239` is visible as source `environment`, can be
  overridden without reentering its key, and reverts when the setting is removed.

## Remaining limits

- The settings cards manage the fixed slots `sdg-239` and `sat-240`; additional
  environment nodes with other ids remain supported but are not edited by these
  cards.
- One satellite card manages one upstream `agentId` (for example `satellite` or
  `enso`). Running both simultaneously still uses `GH_AGENT_NODES` explicitly.
- There is no UI for clearing one credential while keeping the node; use “remove
  saved configuration” to remove the settings override, or update it with a new
  value.
- Real 239/240 end-to-end validation still depends on the deployed gateway and its
  credentials; this work was verified against local mock agent servers and the
  passing Rust/TypeScript checks.
