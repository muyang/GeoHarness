//! Direct 239 Geo-SDG capability surface.
//!
//! Rust GeoHarness's `sdg_239` Agent node composes the 239 Agent endpoints
//! (`orchestrate`, `query`, `chat`, `kb`, `web`) for conversational calls. This
//! module mirrors the rest of the documented 239 HTTP API under `/api/sdg/*`
//! so callers can invoke the evaluation, analysis, chart, spatial, knowledge,
//! compatibility and user-data capabilities directly.
//!
//! Every upstream request uses the admin-managed 239 Agent API key and the
//! short-lived SSO bearer token configured in Settings → Network. The token is
//! never exposed by this module. Callers authenticate to GeoHarness with the
//! normal user cookie or `X-GH-Integration-Key`.
//!
//! The path after `/api/sdg` mirrors the 239 `/api` path:
//! `POST /api/sdg/eval/score` → `POST {239}/api/eval/score`. Only explicitly
//! listed capabilities are forwarded; this is not an open proxy.

use std::time::Duration;

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, RawQuery, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::get;
use axum::{Json, Router};
use serde_json::{json, Value};

use crate::agents::{agent_error, client, json_response, load_nodes, resolve_principal, AgentNode};
use crate::store::Shared;

const SDG_NODE_ID: &str = "sdg-239";
const MAX_SDG_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_SECS: u64 = 120;
const RENDER_TIMEOUT_SECS: u64 = 1_200;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CallMethod {
    Get,
    Post,
}

#[derive(Clone, Copy, Debug)]
struct Capability {
    id: &'static str,
    method: CallMethod,
    /// Path relative to `/api/sdg` in the incoming request.
    path: &'static str,
    /// Path relative to the 239 platform origin.
    upstream: &'static str,
    admin_only: bool,
    timeout_secs: u64,
    description: &'static str,
}

#[rustfmt::skip]
const CAPABILITIES: &[Capability] = &[
    Capability { id: "agent.query", method: CallMethod::Post, path: "agent/query", upstream: "/api/agent/query", admin_only: false, timeout_secs: DEFAULT_TIMEOUT_SECS, description: "Run the 239 simplified general Agent tool router." },
    Capability { id: "agent.orchestrate", method: CallMethod::Post, path: "agent/orchestrate", upstream: "/api/agent/orchestrate", admin_only: false, timeout_secs: 60, description: "Ask the 239 Supervisor for intent and slot routing." },
    Capability { id: "agent.chat", method: CallMethod::Post, path: "agent/chat", upstream: "/api/agent/chat", admin_only: false, timeout_secs: DEFAULT_TIMEOUT_SECS, description: "Call the 239 spatial MGCI Agent." },
    Capability { id: "agent.status", method: CallMethod::Get, path: "agent/status", upstream: "/api/agent/status", admin_only: false, timeout_secs: 30, description: "Read the 239 spatial Agent/LLM status." },
    Capability { id: "llm.status", method: CallMethod::Get, path: "llm/status", upstream: "/api/llm/status", admin_only: false, timeout_secs: 30, description: "Read the 239 LLM configuration status." },
    Capability { id: "llm.chat", method: CallMethod::Post, path: "llm/chat", upstream: "/api/llm/chat", admin_only: false, timeout_secs: DEFAULT_TIMEOUT_SECS, description: "Call the 239 configured LLM message endpoint." },
    Capability { id: "web.answer", method: CallMethod::Post, path: "web/answer", upstream: "/api/web/answer", admin_only: false, timeout_secs: DEFAULT_TIMEOUT_SECS, description: "Run the 239 general web-answer fallback." },
    Capability { id: "auth.status", method: CallMethod::Get, path: "auth/status", upstream: "/api/auth/status", admin_only: true, timeout_secs: 30, description: "Inspect the 239 SSO identity behind the configured token." },
    Capability { id: "eval.score", method: CallMethod::Post, path: "eval/score", upstream: "/api/eval/score", admin_only: false, timeout_secs: DEFAULT_TIMEOUT_SECS, description: "Evaluate indicator values and scores." },
    Capability { id: "eval.summary", method: CallMethod::Post, path: "eval/summary", upstream: "/api/eval/summary", admin_only: false, timeout_secs: DEFAULT_TIMEOUT_SECS, description: "Read a goal/country evaluation summary." },
    Capability { id: "analysis.run", method: CallMethod::Post, path: "analysis/run", upstream: "/api/analysis/run", admin_only: false, timeout_secs: DEFAULT_TIMEOUT_SECS, description: "Run trend, six-dim, anomaly, weakness, tradeoff or coupling analysis." },
    Capability { id: "vendor.eval-charts", method: CallMethod::Post, path: "vendor/eval-charts", upstream: "/api/vendor/eval-charts", admin_only: false, timeout_secs: DEFAULT_TIMEOUT_SECS, description: "Read the platform evaluation chart set (tool01–tool06)." },
    Capability { id: "spatial.catalog.targets", method: CallMethod::Get, path: "spatial/catalog/targets", upstream: "/api/spatial/catalog/targets", admin_only: false, timeout_secs: 60, description: "List spatial target indicators." },
    Capability { id: "spatial.render", method: CallMethod::Post, path: "spatial/render", upstream: "/api/spatial/render", admin_only: false, timeout_secs: RENDER_TIMEOUT_SECS, description: "Render a spatial result and return its layers/artifacts." },
    Capability { id: "spatial.snapshot", method: CallMethod::Post, path: "spatial/snapshot", upstream: "/api/spatial/snapshot", admin_only: false, timeout_secs: RENDER_TIMEOUT_SECS, description: "Create a spatial snapshot for a rendered target." },
    Capability { id: "kb.ask", method: CallMethod::Post, path: "kb/ask", upstream: "/api/kb/ask", admin_only: false, timeout_secs: DEFAULT_TIMEOUT_SECS, description: "Ask the 239 knowledge base." },
    Capability { id: "kb.graph", method: CallMethod::Post, path: "kb/graph", upstream: "/api/kb/graph", admin_only: false, timeout_secs: DEFAULT_TIMEOUT_SECS, description: "Query an SDG knowledge graph neighborhood." },
    Capability { id: "kb.doc", method: CallMethod::Post, path: "kb/doc", upstream: "/api/kb/doc", admin_only: false, timeout_secs: DEFAULT_TIMEOUT_SECS, description: "Read a knowledge document referenced by the graph." },
    Capability { id: "compat.overview", method: CallMethod::Get, path: "compat/overview", upstream: "/api/compat/overview", admin_only: false, timeout_secs: DEFAULT_TIMEOUT_SECS, description: "Read the compatibility overview (optional ?year=YYYY)." },
    Capability { id: "compat.country", method: CallMethod::Get, path: "compat/country/{iso}", upstream: "/api/compat/country/{iso}", admin_only: false, timeout_secs: DEFAULT_TIMEOUT_SECS, description: "Read a country's compatibility dashboard (optional ?year=YYYY)." },
    Capability { id: "user-memory.read", method: CallMethod::Get, path: "user-memory", upstream: "/api/user-memory", admin_only: true, timeout_secs: DEFAULT_TIMEOUT_SECS, description: "Read the configured 239 SSO identity's user memory." },
    Capability { id: "reports.generated.read", method: CallMethod::Get, path: "reports/generated", upstream: "/api/reports/generated", admin_only: true, timeout_secs: DEFAULT_TIMEOUT_SECS, description: "Read the configured 239 SSO identity's generated reports." },
];

#[derive(Clone, Debug)]
struct ResolvedCapability {
    capability: Capability,
    upstream: String,
}

fn valid_country_code(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 16
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
}

fn resolve_capability(raw_path: &str) -> Option<ResolvedCapability> {
    let path = raw_path.trim_start_matches('/');
    if path.is_empty() || path.contains("//") || path.contains('\\') {
        return None;
    }
    if let Some(capability) = CAPABILITIES
        .iter()
        .copied()
        .find(|capability| capability.path == path && !capability.path.contains('{'))
    {
        return Some(ResolvedCapability {
            capability,
            upstream: capability.upstream.to_string(),
        });
    }
    let iso = path.strip_prefix("compat/country/")?;
    if iso.contains('/') || !valid_country_code(iso) {
        return None;
    }
    let capability = CAPABILITIES
        .iter()
        .copied()
        .find(|capability| capability.id == "compat.country")?;
    Some(ResolvedCapability {
        capability,
        upstream: format!("/api/compat/country/{iso}"),
    })
}

fn capability_index() -> Value {
    let capabilities: Vec<Value> = CAPABILITIES
        .iter()
        .map(|capability| {
            let method = match capability.method {
                CallMethod::Get => "GET",
                CallMethod::Post => "POST",
            };
            json!({
                "id": capability.id,
                "method": method,
                "path": format!("/api/sdg/{}", capability.path),
                "upstreamPath": capability.upstream,
                "adminOnly": capability.admin_only,
                "timeoutSeconds": capability.timeout_secs,
                "description": capability.description,
            })
        })
        .collect();
    json!({ "capabilities": capabilities })
}

fn sdg_node(store: &Shared) -> Result<AgentNode, Response> {
    let nodes = load_nodes(store).map_err(|error| {
        agent_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "UPSTREAM_UNAVAILABLE",
            error,
        )
    })?;
    let Some(node) = nodes
        .into_iter()
        .find(|node| node.id == SDG_NODE_ID && node.is_sdg_direct())
    else {
        return Err(agent_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "SDG_NOT_CONFIGURED",
            "the Geo-SDG 239 direct integration is not configured; set its URL, API key and SSO token in Settings → Network",
        ));
    };
    if node.api_key().is_none() {
        return Err(agent_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "SDG_CREDENTIALS_MISSING",
            "the Geo-SDG 239 integration has no Agent API key; configure it in Settings → Network",
        ));
    }
    if node.bearer_token().is_none() {
        return Err(agent_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "SDG_CREDENTIALS_MISSING",
            "the Geo-SDG 239 integration has no SSO bearer token; authorize it in Settings → Network",
        ));
    }
    Ok(node)
}

fn upstream_error_code(value: &Value) -> Option<String> {
    let error = value.get("error")?;
    error
        .as_str()
        .or_else(|| error.get("code").and_then(Value::as_str))
        .map(str::trim)
        .filter(|code| !code.is_empty())
        .map(str::to_string)
}

async fn upstream_call(
    node: &AgentNode,
    capability: &ResolvedCapability,
    method: CallMethod,
    query: &str,
    body: Option<&Value>,
) -> Response {
    let base = node.base_url.trim_end_matches('/');
    let mut url = match reqwest::Url::parse(&format!("{base}{}", capability.upstream)) {
        Ok(url) => url,
        Err(error) => {
            return agent_error(
                StatusCode::BAD_GATEWAY,
                "SDG_UPSTREAM_UNAVAILABLE",
                format!("the 239 integration URL is invalid: {error}"),
            );
        }
    };
    let query = query.trim_start_matches('?');
    if !query.is_empty() {
        if query.chars().any(char::is_control) {
            return agent_error(
                StatusCode::BAD_REQUEST,
                "INVALID_REQUEST",
                "the query string contains control characters",
            );
        }
        url.set_query(Some(query));
    }
    let method = match method {
        CallMethod::Get => reqwest::Method::GET,
        CallMethod::Post => reqwest::Method::POST,
    };
    let mut request = client()
        .request(method, url)
        .header("Accept", "application/json")
        .timeout(Duration::from_secs(capability.capability.timeout_secs));
    if let Some(key) = node.api_key() {
        request = request.header("X-API-Key", key);
    }
    if let Some(token) = node.bearer_token() {
        request = request.header("Authorization", format!("Bearer {token}"));
    }
    if let Some(body) = body {
        request = request
            .header("Content-Type", "application/json")
            .body(body.to_string());
    }
    let response = match request.send().await {
        Ok(response) => response,
        Err(error) => {
            let (status, code, message) = if error.is_timeout() {
                (
                    StatusCode::GATEWAY_TIMEOUT,
                    "SDG_TIMEOUT",
                    format!("the 239 capability {} timed out", capability.capability.id),
                )
            } else {
                (
                    StatusCode::BAD_GATEWAY,
                    "SDG_UPSTREAM_UNAVAILABLE",
                    format!(
                        "the 239 capability {} could not be reached: {error}",
                        capability.capability.id
                    ),
                )
            };
            return agent_error(status, code, message);
        }
    };
    let status = response.status();
    if let Some(length) = response.content_length() {
        if length > MAX_SDG_RESPONSE_BYTES as u64 {
            return agent_error(
                StatusCode::BAD_GATEWAY,
                "SDG_RESPONSE_TOO_LARGE",
                "the 239 capability response exceeds the 16 MiB limit",
            );
        }
    }
    let bytes = match response.bytes().await {
        Ok(bytes) => bytes,
        Err(error) => {
            return agent_error(
                StatusCode::BAD_GATEWAY,
                "SDG_UPSTREAM_UNAVAILABLE",
                format!("the 239 capability response could not be read: {error}"),
            );
        }
    };
    if bytes.len() > MAX_SDG_RESPONSE_BYTES {
        return agent_error(
            StatusCode::BAD_GATEWAY,
            "SDG_RESPONSE_TOO_LARGE",
            "the 239 capability response exceeds the 16 MiB limit",
        );
    }
    let parsed = serde_json::from_slice::<Value>(&bytes).ok();
    if !status.is_success() {
        if status.is_redirection()
            || status == StatusCode::UNAUTHORIZED
            || status == StatusCode::FORBIDDEN
        {
            let suffix = parsed
                .as_ref()
                .and_then(upstream_error_code)
                .map(|code| format!(" ({code})"))
                .unwrap_or_default();
            return agent_error(
                StatusCode::BAD_GATEWAY,
                "SDG_AUTH_REQUIRED",
                format!(
                    "239 rejected the configured 239 Agent API key or SSO token{suffix}; refresh the 239 SSO Token in Settings → Network"
                ),
            );
        }
        return match parsed {
            Some(value) => json_response(status, value),
            None => agent_error(
                StatusCode::BAD_GATEWAY,
                "SDG_UPSTREAM_ERROR",
                format!(
                    "the 239 capability {} returned HTTP {} without a JSON body",
                    capability.capability.id,
                    status.as_u16()
                ),
            ),
        };
    }
    match parsed {
        Some(value) => json_response(StatusCode::OK, value),
        None => agent_error(
            StatusCode::BAD_GATEWAY,
            "SDG_UPSTREAM_INVALID_RESPONSE",
            format!(
                "the 239 capability {} returned non-JSON content",
                capability.capability.id
            ),
        ),
    }
}

async fn capability_invoke(
    store: Shared,
    headers: HeaderMap,
    raw_path: String,
    method: CallMethod,
    query: String,
    body: Option<Result<Json<Value>, JsonRejection>>,
) -> Response {
    let principal = match resolve_principal(&store, &headers, None) {
        Ok(principal) => principal,
        Err(response) => return response,
    };
    let Some(capability) = resolve_capability(&raw_path) else {
        return agent_error(
            StatusCode::NOT_FOUND,
            "NOT_FOUND",
            "unknown Geo-SDG capability",
        );
    };
    if capability.capability.admin_only && !principal.is_admin && !principal.is_service {
        return agent_error(
            StatusCode::FORBIDDEN,
            "FORBIDDEN",
            "this Geo-SDG capability is restricted to admins or the GeoHarness integration key",
        );
    }
    if capability.capability.method != method {
        return agent_error(
            StatusCode::METHOD_NOT_ALLOWED,
            "METHOD_NOT_ALLOWED",
            format!(
                "the Geo-SDG capability {} requires {}",
                capability.capability.id,
                match capability.capability.method {
                    CallMethod::Get => "GET",
                    CallMethod::Post => "POST",
                }
            ),
        );
    }
    let payload = if method == CallMethod::Post {
        match body {
            Some(Ok(Json(value))) => Some(value),
            Some(Err(_)) | None => {
                return agent_error(
                    StatusCode::BAD_REQUEST,
                    "INVALID_REQUEST",
                    "the request body must be a valid JSON object",
                );
            }
        }
    } else {
        None
    };
    let node = match sdg_node(&store) {
        Ok(node) => node,
        Err(response) => return response,
    };
    upstream_call(&node, &capability, method, &query, payload.as_ref()).await
}

async fn capability_index_handler(State(store): State<Shared>, headers: HeaderMap) -> Response {
    if let Err(response) = resolve_principal(&store, &headers, None) {
        return response;
    }
    let mut out = capability_index();
    let configured = load_nodes(&store)
        .ok()
        .and_then(|nodes| {
            nodes
                .into_iter()
                .find(|node| node.id == SDG_NODE_ID && node.is_sdg_direct())
        })
        .map(|node| {
            (
                node.api_key().is_some(),
                node.bearer_token().is_some(),
                node.base_url,
            )
        })
        .unwrap_or((false, false, String::new()));
    out["configured"] = json!(configured.0 && configured.1);
    out["apiKeyConfigured"] = json!(configured.0);
    out["bearerTokenConfigured"] = json!(configured.1);
    if !configured.2.is_empty() {
        out["url"] = json!(configured.2);
    }
    json_response(StatusCode::OK, out)
}

async fn capability_get(
    State(store): State<Shared>,
    headers: HeaderMap,
    Path(path): Path<String>,
    RawQuery(query): RawQuery,
) -> Response {
    capability_invoke(
        store,
        headers,
        path,
        CallMethod::Get,
        query.unwrap_or_default(),
        None,
    )
    .await
}

async fn capability_post(
    State(store): State<Shared>,
    headers: HeaderMap,
    Path(path): Path<String>,
    RawQuery(query): RawQuery,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    capability_invoke(
        store,
        headers,
        path,
        CallMethod::Post,
        query.unwrap_or_default(),
        Some(body),
    )
    .await
}

/// Mounted by the main router. Must be merged after the Agent routes so its
/// static capability list can coexist with the `/api/agent/*` surface.
pub(crate) fn router() -> Router<Shared> {
    Router::new()
        .route("/api/sdg/capabilities", get(capability_index_handler))
        .route(
            "/api/sdg/{*path}",
            get(capability_get).post(capability_post),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capabilities_are_whitelisted_and_methods_are_preserved() {
        let eval = resolve_capability("eval/score").expect("eval.score is allowed");
        assert_eq!(eval.capability.id, "eval.score");
        assert_eq!(eval.upstream, "/api/eval/score");
        assert_eq!(eval.capability.method, CallMethod::Post);

        let compat = resolve_capability("compat/country/MEX").expect("country is allowed");
        assert_eq!(compat.capability.id, "compat.country");
        assert_eq!(compat.upstream, "/api/compat/country/MEX");
        assert_eq!(compat.capability.method, CallMethod::Get);

        assert!(resolve_capability("eval/unknown").is_none());
        assert!(resolve_capability("agent/sso-token").is_none());
        assert!(resolve_capability("compat/country/../reports/generated").is_none());
        assert!(resolve_capability("compat/country/MEX/extra").is_none());
    }

    #[test]
    fn sensitive_capabilities_are_marked_admin_only() {
        for path in ["user-memory", "reports/generated", "auth/status"] {
            let resolved = resolve_capability(path).unwrap();
            assert!(resolved.capability.admin_only, "{path}");
        }
        assert!(
            !resolve_capability("eval/score")
                .unwrap()
                .capability
                .admin_only
        );
    }
}
