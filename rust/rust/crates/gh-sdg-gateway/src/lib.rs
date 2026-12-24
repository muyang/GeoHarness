//! A small, authenticated gateway and in-process client for the 239 Geo-SDG
//! Agent API.
//!
//! Why this exists
//! ---------------
//! The original 239 platform exposed its Agents only to same-origin browser
//! sessions (`sdgplat_sso` cookie), with no CORS and no machine auth. This
//! crate was first written as a gateway sidecar for that environment.
//!
//! 239 now supports CORS and a two-credential integration path:
//! `X-API-Key: <239 Agent API Key>` plus
//! `Authorization: Bearer <short-lived SSO token>`. Rust GeoHarness uses this
//! crate's `GatewayConfig::direct`/`direct_chat` API in-process with those two
//! credentials, so no separate sidecar is required. The original HTTP gateway
//! remains available for deployments that still need a sidecar; its upstream
//! supports the same dual-credential headers.
//!
//! The composition implemented here uses the interfaces that the 239 platform
//! actually serves today:
//!
//! * `POST /api/agent/orchestrate` (Supervisor; only returns a route)
//! * `POST /api/agent/query` (simplified evaluation/knowledge tool router)
//! * `POST /api/agent/chat` (spatial MGCI sub-agent)
//! * `POST /api/kb/ask` (knowledge answers)
//! * `POST /api/web/answer` (general fallback)
//!
//! It deliberately does not claim to reproduce the full browser workbench UI:
//! rich charts, the Explore session and workflow cards live in the 239 frontend
//! and are exposed through Rust GeoHarness's explicit `/api/sdg/*` capability
//! routes rather than through this chat composition.

use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::rejection::JsonRejection;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use reqwest::redirect::Policy;
use serde_json::{json, Map, Value};
use uuid::Uuid;

pub const SERVICE_NAME: &str = "geoharness-sdg-gateway";
pub const INTEGRATION_KEY_HEADER: &str = "x-sdg-integration-key";

const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;
const DEFAULT_BIND: &str = "127.0.0.1:8099";
const DEFAULT_UPSTREAM: &str = "http://127.0.0.1:8093";
const DEFAULT_BUDGET_MS: u64 = 90_000;
const DEFAULT_ORCHESTRATE_TIMEOUT_MS: u64 = 15_000;
const DEFAULT_HEALTH_TIMEOUT_MS: u64 = 3_000;
const MAX_MESSAGE_CHARS: usize = 20_000;
const MAX_HISTORY_ENTRIES: usize = 8;
const MAX_HISTORY_CHARS: usize = 4_000;

/// Runtime configuration. The API keys are never exposed by any endpoint.
#[derive(Clone)]
pub struct GatewayConfig {
    pub upstream: String,
    pub client: reqwest::Client,
    pub api_keys: Vec<String>,
    /// Optional Cookie header for deployments where the gateway is not on the
    /// 239 host. On the 239 host this must stay unset: loopback calls use 239's
    /// local mode, so the gateway never needs the user's SSO cookie.
    pub upstream_cookie: Option<String>,
    /// 239 Agent API key sent as `X-API-Key`. Used by the current dual-credential
    /// integration; the original sidecar could leave this unset and rely on
    /// loopback local mode.
    pub upstream_api_key: Option<String>,
    /// Short-lived 239 SSO bearer token sent as `Authorization: Bearer ...`.
    pub upstream_bearer_token: Option<String>,
    pub request_budget: Duration,
    pub orchestrate_timeout: Duration,
    pub health_timeout: Duration,
    pub bind: String,
    pub max_message_chars: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    Auto,
    Query,
    Spatial,
    Knowledge,
    Web,
}

impl Mode {
    fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "auto" | "" => Some(Self::Auto),
            "query" | "evaluate" | "explain" => Some(Self::Query),
            "spatial" | "mgci" | "chat" => Some(Self::Spatial),
            "knowledge" | "kb" => Some(Self::Knowledge),
            "web" | "answer" => Some(Self::Web),
            _ => None,
        }
    }
}

#[derive(Clone, Debug)]
struct ChatInput {
    request_id: String,
    session_id: Option<String>,
    message: String,
    lang: String,
    context: Value,
    history: Vec<Value>,
    include_trace: bool,
    include_cards: bool,
    mode: Mode,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum UpstreamKind {
    Invalid,
    Unauthorized,
    RateLimited,
    Timeout,
    Unavailable,
}

#[derive(Clone, Debug)]
struct UpstreamError {
    kind: UpstreamKind,
    detail: Option<String>,
}

#[derive(Clone, Debug)]
struct UnifiedAnswer {
    intent: String,
    route: String,
    answer: String,
    cards: Vec<Value>,
    actions: Vec<Value>,
    references: Vec<Value>,
    trace: Vec<Value>,
    tool: Option<String>,
    slots: Option<Value>,
    sources: Option<Value>,
    engine: Option<String>,
}

#[derive(Clone, Debug)]
struct Failure {
    status: StatusCode,
    code: &'static str,
    message: String,
    intent: Option<String>,
    route: Option<String>,
    trace: Vec<Value>,
}

impl Failure {
    fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
            intent: None,
            route: None,
            trace: Vec::new(),
        }
    }

    fn with_route(mut self, intent: Option<String>, route: Option<String>) -> Self {
        self.intent = intent;
        self.route = route;
        self
    }

    fn with_trace(mut self, trace: Vec<Value>) -> Self {
        self.trace = trace;
        self
    }
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let a = a.as_bytes();
    let b = b.as_bytes();
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b) {
        diff |= x ^ y;
    }
    diff == 0
}

fn env_secs_ms(name: &str, default_ms: u64) -> Duration {
    std::env::var(name)
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(Duration::from_millis)
        .unwrap_or(Duration::from_millis(default_ms))
}

impl GatewayConfig {
    /// Build the gateway from environment variables. Secrets are required: a
    /// gateway without a key must not start quietly in front of an internal
    /// LM-backed API.
    pub fn from_env() -> Result<Self, String> {
        let mut keys: Vec<String> = Vec::new();
        for name in ["SDG_INTEGRATION_KEY", "SDG_GATEWAY_API_KEY"] {
            if let Ok(value) = std::env::var(name) {
                for key in value.split(',').map(str::trim).filter(|k| !k.is_empty()) {
                    keys.push(key.to_string());
                }
            }
        }
        if let Ok(value) = std::env::var("SDG_INTEGRATION_KEYS") {
            for key in value.split(',').map(str::trim).filter(|k| !k.is_empty()) {
                keys.push(key.to_string());
            }
        }
        keys.sort();
        keys.dedup();
        if keys.is_empty() {
            return Err(
                "SDG_INTEGRATION_KEY (or SDG_INTEGRATION_KEYS) is required; refusing to start an unauthenticated 239 gateway"
                    .into(),
            );
        }
        if keys.iter().any(|key| key.len() < 16) {
            return Err("SDG integration keys must be at least 16 characters".into());
        }

        let upstream = std::env::var("SDG_UPSTREAM_BASE")
            .unwrap_or_else(|_| DEFAULT_UPSTREAM.into())
            .trim()
            .trim_end_matches('/')
            .to_string();
        let parsed = reqwest::Url::parse(&upstream)
            .map_err(|error| format!("SDG_UPSTREAM_BASE is not a URL: {error}"))?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err("SDG_UPSTREAM_BASE must be http or https".into());
        }
        let upstream_cookie = std::env::var("SDG_UPSTREAM_COOKIE")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());
        let upstream_api_key = std::env::var("SDG_UPSTREAM_API_KEY")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());
        let upstream_bearer_token = std::env::var("SDG_UPSTREAM_BEARER_TOKEN")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());
        if upstream_cookie.is_none()
            && upstream_api_key.is_none()
            && upstream_bearer_token.is_none()
            && !upstream_host_is_loopback(&parsed)
        {
            tracing::warn!(
                %upstream,
                "SDG_UPSTREAM_BASE is not loopback and no SDG_UPSTREAM_(API_KEY|BEARER_TOKEN|COOKIE) is configured; 239 will reject upstream calls"
            );
        }

        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .redirect(Policy::none())
            .no_proxy()
            .build()
            .map_err(|error| format!("could not build the HTTP client: {error}"))?;

        Ok(Self {
            upstream,
            client,
            api_keys: keys,
            upstream_cookie,
            upstream_api_key,
            upstream_bearer_token,
            request_budget: env_secs_ms("SDG_GATEWAY_BUDGET_MS", DEFAULT_BUDGET_MS),
            orchestrate_timeout: env_secs_ms(
                "SDG_ORCHESTRATE_TIMEOUT_MS",
                DEFAULT_ORCHESTRATE_TIMEOUT_MS,
            ),
            health_timeout: env_secs_ms("SDG_HEALTH_TIMEOUT_MS", DEFAULT_HEALTH_TIMEOUT_MS),
            bind: std::env::var("SDG_GATEWAY_BIND").unwrap_or_else(|_| DEFAULT_BIND.into()),
            max_message_chars: MAX_MESSAGE_CHARS,
        })
    }

    /// Build an in-process client for the current 239 dual-credential contract.
    /// Rust GeoHarness uses this instead of deploying the HTTP sidecar: the
    /// caller supplies the currently active short-lived SSO bearer token, so the
    /// token can be refreshed without restarting any process.
    pub fn direct(
        upstream: &str,
        api_key: &str,
        bearer_token: &str,
        request_budget: Duration,
    ) -> Result<Self, String> {
        let upstream = upstream.trim().trim_end_matches('/').to_string();
        let parsed = reqwest::Url::parse(&upstream)
            .map_err(|error| format!("SDG upstream is not a URL: {error}"))?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err("SDG upstream must be http or https".into());
        }
        let api_key = api_key.trim();
        let bearer_token = bearer_token.trim();
        if api_key.is_empty() {
            return Err("a 239 Agent API key is required".into());
        }
        if bearer_token.is_empty() {
            return Err("a 239 SSO bearer token is required".into());
        }
        if api_key.chars().any(char::is_control) || bearer_token.chars().any(char::is_control) {
            return Err("the 239 credentials contain invalid control characters".into());
        }
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .redirect(Policy::none())
            .no_proxy()
            .build()
            .map_err(|error| format!("could not build the HTTP client: {error}"))?;
        let request_budget = request_budget.max(Duration::from_millis(100));
        Ok(Self {
            upstream,
            client,
            api_keys: Vec::new(),
            upstream_cookie: None,
            upstream_api_key: Some(api_key.to_string()),
            upstream_bearer_token: Some(bearer_token.to_string()),
            request_budget,
            orchestrate_timeout: Duration::from_secs(15).min(request_budget),
            health_timeout: Duration::from_secs(3).min(request_budget),
            bind: DEFAULT_BIND.into(),
            max_message_chars: MAX_MESSAGE_CHARS,
        })
    }

    fn apply_upstream_auth(&self, mut request: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        if let Some(key) = &self.upstream_api_key {
            request = request.header("X-API-Key", key);
        }
        if let Some(token) = &self.upstream_bearer_token {
            request = request.header("Authorization", format!("Bearer {token}"));
        }
        if let Some(cookie) = &self.upstream_cookie {
            request = request.header("Cookie", cookie);
        }
        request
    }

    /// Compose one Agent answer in-process. This is the entry point used by
    /// Rust GeoHarness's native `sdg_239` Agent node; it has no inbound gateway
    /// key because the GeoHarness API layer already authenticated the caller.
    /// The returned JSON is the same unified response shape as the sidecar's
    /// `/api/integrations/agent/chat`.
    pub async fn direct_chat(&self, body: &Value) -> (StatusCode, Value) {
        let started = Instant::now();
        let request_id = request_id_of(body).unwrap_or_else(generated_request_id);
        let input = match parse_chat_input(body, None) {
            Ok(input) => input,
            Err(message) => {
                let failure = Failure::new(StatusCode::BAD_REQUEST, "INVALID_REQUEST", message);
                let status = failure.status;
                let body = failure_body(
                    &failure,
                    &request_id,
                    None,
                    false,
                    started.elapsed(),
                );
                return (status, body);
            }
        };
        let include_trace = input.include_trace;
        let session_id = input.session_id.clone();
        match compose(self, &input).await {
            Ok(answer) => (
                StatusCode::OK,
                success_body(&input, answer, started.elapsed()),
            ),
            Err(failure) => {
                let status = failure.status;
                let body = failure_body(
                    &failure,
                    &request_id,
                    session_id.as_deref(),
                    include_trace,
                    started.elapsed(),
                );
                (status, body)
            }
        }
    }

    fn authorized(&self, headers: &HeaderMap) -> bool {
        headers
            .get_all(INTEGRATION_KEY_HEADER)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .any(|presented| {
                self.api_keys
                    .iter()
                    .any(|key| constant_time_eq(presented.trim(), key))
            })
    }

    async fn upstream_post(
        &self,
        path: &str,
        body: &Value,
        timeout: Duration,
    ) -> Result<Value, UpstreamError> {
        let request = self
            .client
            .post(format!("{}{}", self.upstream, path))
            .header("Accept", "application/json")
            .header("Content-Type", "application/json")
            .timeout(timeout)
            .body(body.to_string());
        let request = self.apply_upstream_auth(request);
        let response = request.send().await.map_err(|error| {
            if error.is_timeout() {
                UpstreamError {
                    kind: UpstreamKind::Timeout,
                    detail: None,
                }
            } else {
                UpstreamError {
                    kind: UpstreamKind::Unavailable,
                    detail: Some(error.to_string()),
                }
            }
        })?;
        let status = response.status();
        let bytes = response.bytes().await.map_err(|error| UpstreamError {
            kind: UpstreamKind::Unavailable,
            detail: Some(error.to_string()),
        })?;
        if !status.is_success() {
            let parsed = serde_json::from_slice::<Value>(&bytes).ok();
            let detail = parsed.as_ref().and_then(upstream_error_text);
            let kind = if status.is_redirection() {
                UpstreamKind::Unauthorized
            } else {
                match status.as_u16() {
                    400 | 422 => UpstreamKind::Invalid,
                    401 | 403 => UpstreamKind::Unauthorized,
                    408 | 504 => UpstreamKind::Timeout,
                    429 => UpstreamKind::RateLimited,
                    _ => UpstreamKind::Unavailable,
                }
            };
            return Err(UpstreamError {
                kind,
                detail: detail.or_else(|| Some(format!("HTTP {}", status.as_u16()))),
            });
        }
        serde_json::from_slice::<Value>(&bytes).map_err(|error| UpstreamError {
            kind: UpstreamKind::Unavailable,
            detail: Some(format!("upstream returned non-JSON: {error}")),
        })
    }

    async fn health_upstream(&self) -> Result<Value, UpstreamError> {
        let request = self
            .client
            .get(format!("{}/api/llm/status", self.upstream))
            .header("Accept", "application/json")
            .timeout(self.health_timeout);
        let request = self.apply_upstream_auth(request);
        let response = request.send().await.map_err(|error| UpstreamError {
            kind: if error.is_timeout() {
                UpstreamKind::Timeout
            } else {
                UpstreamKind::Unavailable
            },
            detail: Some(error.to_string()),
        })?;
        let status = response.status();
        let bytes = response.bytes().await.map_err(|error| UpstreamError {
            kind: UpstreamKind::Unavailable,
            detail: Some(error.to_string()),
        })?;
        if !status.is_success() {
            return Err(UpstreamError {
                kind: if status.is_redirection() {
                    UpstreamKind::Unauthorized
                } else {
                    UpstreamKind::Unavailable
                },
                detail: Some(format!("HTTP {}", status.as_u16())),
            });
        }
        serde_json::from_slice::<Value>(&bytes).map_err(|error| UpstreamError {
            kind: UpstreamKind::Unavailable,
            detail: Some(error.to_string()),
        })
    }
}

fn upstream_host_is_loopback(url: &reqwest::Url) -> bool {
    match url.host_str() {
        Some("localhost") => true,
        Some(host) => host
            .parse::<std::net::IpAddr>()
            .map(|ip| ip.is_loopback())
            .unwrap_or(false),
        None => false,
    }
}

fn upstream_error_text(value: &Value) -> Option<String> {
    if let Some(error) = value.get("error") {
        if let Some(text) = error.as_str() {
            return Some(text.to_string());
        }
        if let Some(text) = error.get("message").and_then(Value::as_str) {
            return Some(text.to_string());
        }
    }
    value
        .get("message")
        .or_else(|| value.get("detail"))
        .and_then(Value::as_str)
        .map(str::to_string)
}

fn clean_detail(detail: Option<&str>) -> String {
    let text = detail.unwrap_or("").trim();
    if text.is_empty() {
        return String::new();
    }
    text.chars().take(240).collect()
}

fn remaining(deadline: Instant) -> Option<Duration> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|left| !left.is_zero())
}

fn request_id_of(body: &Value) -> Option<String> {
    body.get("request_id")
        .or_else(|| body.get("requestId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.chars().count() <= 128)
        .map(str::to_string)
}

fn generated_request_id() -> String {
    format!("req_{}", Uuid::new_v4().simple())
}

fn parse_history(history: &[Value], limit: usize) -> Vec<Value> {
    history
        .iter()
        .rev()
        .filter_map(|entry| {
            let object = entry.as_object()?;
            let role = match object.get("role").and_then(Value::as_str) {
                Some("user") => "user",
                Some("assistant") | Some("agent") | Some("model") => "assistant",
                _ => return None,
            };
            let content = object
                .get("content")
                .or_else(|| object.get("text"))
                .and_then(Value::as_str)?;
            let content: String = content.chars().take(MAX_HISTORY_CHARS).collect();
            Some(json!({ "role": role, "content": content }))
        })
        .take(limit)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect()
}

fn parse_chat_input(body: &Value, forced_mode: Option<Mode>) -> Result<ChatInput, String> {
    let object = body
        .as_object()
        .ok_or_else(|| "request body must be a JSON object".to_string())?;
    let message = object
        .get("message")
        .or_else(|| object.get("question"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "message is required".to_string())?
        .to_string();
    if message.chars().count() > MAX_MESSAGE_CHARS {
        return Err(format!(
            "message is longer than {MAX_MESSAGE_CHARS} characters"
        ));
    }
    let context = match object.get("context") {
        None | Some(Value::Null) => Value::Object(Map::new()),
        Some(value) if value.is_object() => value.clone(),
        Some(_) => return Err("context must be an object".into()),
    };
    let history = match object.get("history") {
        None | Some(Value::Null) => Vec::new(),
        Some(value) if value.is_array() => value.as_array().cloned().unwrap_or_default(),
        Some(_) => return Err("history must be an array".into()),
    };
    let options = object.get("options").cloned().unwrap_or_else(|| json!({}));
    if !options.is_object() {
        return Err("options must be an object".into());
    }
    let include_trace = options
        .get("include_trace")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let include_cards = options
        .get("include_cards")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let mode = match forced_mode {
        Some(mode) => mode,
        None => {
            let raw = options
                .get("mode")
                .and_then(Value::as_str)
                .or_else(|| object.get("mode").and_then(Value::as_str))
                .unwrap_or("auto");
            Mode::parse(raw).ok_or_else(|| format!("unknown options.mode {raw:?}"))?
        }
    };
    let session_id = object
        .get("session_id")
        .or_else(|| object.get("sessionId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(256).collect::<String>());
    let lang = object
        .get("lang")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("zh")
        .chars()
        .take(16)
        .collect();
    Ok(ChatInput {
        request_id: request_id_of(body).unwrap_or_else(generated_request_id),
        session_id,
        message,
        lang,
        context,
        history,
        include_trace,
        include_cards,
        mode,
    })
}

/// Convert the six supported names to the ISO-3166 alpha-3 codes that the
/// evaluation and spatial endpoints expect. Unknown strings are left alone.
fn iso_for_country(value: &str) -> Option<&'static str> {
    match value.trim().to_ascii_lowercase().as_str() {
        "mex" | "mexico" | "墨西哥" | "墨西哥合众国" => Some("MEX"),
        "are" | "uae" | "united arab emirates" | "阿联酋" | "阿拉伯联合酋长国" => {
            Some("ARE")
        }
        "pan" | "panama" | "巴拿马" => Some("PAN"),
        "phl" | "philippines" | "菲律宾" => Some("PHL"),
        "mng" | "mongolia" | "蒙古" => Some("MNG"),
        "gha" | "ghana" | "加纳" => Some("GHA"),
        _ => None,
    }
}

fn string_field<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|key| value.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn year_of(value: &Value) -> Option<i64> {
    value
        .get("year")
        .and_then(Value::as_i64)
        .or_else(|| value.get("to").and_then(Value::as_i64))
        .filter(|year| *year > 0)
}

fn build_query_context(input: &ChatInput, orchestrated: Option<&Value>) -> Value {
    let mut context = input.context.as_object().cloned().unwrap_or_default();
    if let Some(orch) = orchestrated {
        if !context.contains_key("country") {
            if let Some(country) = string_field(orch, &["country", "place"]) {
                context.insert(
                    "country".into(),
                    Value::String(iso_for_country(country).unwrap_or(country).to_string()),
                );
            }
        }
        if !context.contains_key("goal") {
            if let Some(goal) = orch
                .get("goal")
                .and_then(Value::as_str)
                .filter(|g| !g.trim().is_empty())
            {
                context.insert("goal".into(), Value::String(goal.to_string()));
            }
        }
        if !context.contains_key("codes") {
            if let Some(codes) = orch.get("codes").and_then(Value::as_array) {
                let codes: Vec<Value> = codes
                    .iter()
                    .filter_map(|code| match code {
                        Value::String(s) if !s.trim().is_empty() => Some(Value::String(s.clone())),
                        Value::Number(n) => Some(Value::String(n.to_string())),
                        _ => None,
                    })
                    .collect();
                if !codes.is_empty() {
                    context.insert("codes".into(), Value::Array(codes));
                }
            }
        }
        if !context.contains_key("year") {
            if let Some(year) = year_of(orch) {
                context.insert("year".into(), json!(year));
            }
        }
    }
    Value::Object(context)
}

fn build_spatial_context(input: &ChatInput, orchestrated: Option<&Value>) -> Value {
    let mut context = input.context.as_object().cloned().unwrap_or_default();
    if !context.contains_key("iso") {
        let candidate = context
            .get("country")
            .and_then(Value::as_str)
            .or_else(|| orchestrated.and_then(|o| string_field(o, &["country", "place"])))
            .and_then(iso_for_country);
        if let Some(iso) = candidate {
            context.insert("iso".into(), Value::String(iso.to_string()));
        }
    }
    if !context.contains_key("year") {
        let year = input
            .context
            .get("year")
            .and_then(Value::as_i64)
            .or_else(|| orchestrated.and_then(year_of));
        if let Some(year) = year {
            context.insert("year".into(), json!(year));
        }
    }
    Value::Object(context)
}

fn looks_spatial(message: &str, context: &Value) -> bool {
    let lower = message.to_ascii_lowercase();
    let markers = ["mgci", "山区绿地", "绿地覆盖", "15.4.2", "spatial"];
    if markers.iter().any(|marker| lower.contains(marker)) {
        return true;
    }
    context.get("threshold").is_some() && (message.contains("蒙古") || message.contains("墨西哥"))
}

fn markdown_cell(value: &Value) -> String {
    let text = match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => number.to_string(),
        other => {
            if let Some(label) = other.get("label").and_then(Value::as_str) {
                label.to_string()
            } else {
                other.to_string()
            }
        }
    };
    text.replace('|', "\\|")
        .replace(['\n', '\r'], " ")
        .chars()
        .take(120)
        .collect()
}

fn markdown_table(rows: &[Value]) -> Option<String> {
    let objects: Vec<&Map<String, Value>> = rows.iter().filter_map(Value::as_object).collect();
    if objects.is_empty() {
        return None;
    }
    let mut columns: Vec<String> = Vec::new();
    for row in &objects {
        for key in row.keys() {
            if !columns.contains(key) && columns.len() < 8 {
                columns.push(key.clone());
            }
        }
    }
    if columns.is_empty() {
        return None;
    }
    let mut text = String::new();
    text.push('|');
    for column in &columns {
        text.push_str(&format!(
            " {} |",
            markdown_cell(&Value::String(column.clone()))
        ));
    }
    text.push_str("\n|");
    for _ in &columns {
        text.push_str(" --- |");
    }
    for row in objects.iter().take(50) {
        text.push_str("\n|");
        for column in &columns {
            text.push_str(&format!(
                " {} |",
                markdown_cell(row.get(column).unwrap_or(&Value::Null))
            ));
        }
    }
    if objects.len() > 50 {
        text.push_str(&format!("\n\n_{} more rows omitted._", objects.len() - 50));
    }
    Some(text)
}

fn references_from(value: &Value) -> Vec<Value> {
    let list = value
        .get("sources")
        .or_else(|| value.get("references"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    list.into_iter()
        .filter_map(|item| match item {
            Value::String(title) if !title.trim().is_empty() => {
                Some(json!({ "type": "source", "title": title }))
            }
            Value::Object(_) => Some(item),
            _ => None,
        })
        .collect()
}

fn trace_entry(
    agent: &str,
    call: &str,
    started: Instant,
    ok: bool,
    detail: Option<Value>,
) -> Value {
    let mut entry = json!({
        "agent": agent,
        "call": call,
        "ok": ok,
        "ms": started.elapsed().as_millis() as u64,
    });
    if let Some(detail) = detail {
        entry["detail"] = detail;
    }
    entry
}

fn answer_from_bodies(value: &Value) -> Option<String> {
    for key in ["answer", "reply", "summary", "text", "content"] {
        if let Some(text) = value.get(key).and_then(Value::as_str) {
            if !text.trim().is_empty() {
                return Some(text.to_string());
            }
        }
    }
    for container in ["result", "data"] {
        if let Some(nested) = value.get(container) {
            for key in ["answer", "reply", "summary", "text", "content"] {
                if let Some(text) = nested.get(key).and_then(Value::as_str) {
                    if !text.trim().is_empty() {
                        return Some(text.to_string());
                    }
                }
            }
        }
    }
    None
}

fn error_from_body(value: &Value) -> Option<String> {
    upstream_error_text(value)
}

fn query_card(
    rows: &[Value],
    tool: Option<&str>,
    slots: Option<&Value>,
    sources: Option<&Value>,
) -> Value {
    let title = match tool {
        Some("database.compare") => "SDG comparison",
        Some("database.summary") => "SDG target summary",
        Some("database.indicator") => "SDG indicator",
        _ => "SDG query result",
    };
    let mut card = json!({
        "type": "table",
        "title": title,
        "rows": rows,
    });
    if let Some(tool) = tool {
        card["tool"] = json!(tool);
    }
    if let Some(slots) = slots {
        card["slots"] = slots.clone();
    }
    if let Some(sources) = sources {
        card["sources"] = sources.clone();
    }
    card
}

fn upstream_failure(
    error: &UpstreamError,
    intent: Option<String>,
    route: Option<String>,
    trace: Vec<Value>,
) -> Failure {
    let (status, code, message) = match error.kind {
        UpstreamKind::Invalid => (
            StatusCode::BAD_REQUEST,
            "INVALID_REQUEST",
            match clean_detail(error.detail.as_deref()) {
                text if text.is_empty() => "The SDG agent rejected the request.".to_string(),
                text => format!("The SDG agent rejected the request: {text}"),
            },
        ),
        UpstreamKind::Unauthorized => (
            StatusCode::BAD_GATEWAY,
            "UPSTREAM_UNAVAILABLE",
            "The SDG client could not authenticate to the 239 platform. Check the 239 API key and SSO bearer token."
                .to_string(),
        ),
        UpstreamKind::RateLimited => (
            StatusCode::TOO_MANY_REQUESTS,
            "RATE_LIMITED",
            "The SDG agent is rate limiting requests; retry later.".to_string(),
        ),
        UpstreamKind::Timeout => (
            StatusCode::GATEWAY_TIMEOUT,
            "AGENT_TIMEOUT",
            "The SDG agent did not answer before the request deadline.".to_string(),
        ),
        UpstreamKind::Unavailable => (
            StatusCode::BAD_GATEWAY,
            "UPSTREAM_UNAVAILABLE",
            match clean_detail(error.detail.as_deref()) {
                text if text.is_empty() => "The SDG agent service is unavailable.".to_string(),
                text => format!("The SDG agent service is unavailable: {text}"),
            },
        ),
    };
    Failure {
        status,
        code,
        message,
        intent,
        route,
        trace,
    }
}

async fn orchestrate(
    cfg: &GatewayConfig,
    input: &ChatInput,
    deadline: Instant,
    trace: &mut Vec<Value>,
) -> Option<Value> {
    let started = Instant::now();
    let timeout = remaining(deadline)?.min(cfg.orchestrate_timeout);
    let body = json!({
        "question": input.message,
        "context": input.context,
        "session_id": input.session_id,
        "history": parse_history(&input.history, MAX_HISTORY_ENTRIES),
        "lang": input.lang,
    });
    match cfg
        .upstream_post("/api/agent/orchestrate", &body, timeout)
        .await
    {
        Ok(value) if value.get("ok").and_then(Value::as_bool).unwrap_or(false) => {
            trace.push(trace_entry(
                "supervisor",
                "orchestrate",
                started,
                true,
                None,
            ));
            Some(value)
        }
        Ok(value) => {
            let detail = error_from_body(&value);
            trace.push(trace_entry(
                "supervisor",
                "orchestrate",
                started,
                false,
                detail.map(Value::String),
            ));
            None
        }
        Err(error) => {
            trace.push(trace_entry(
                "supervisor",
                "orchestrate",
                started,
                false,
                Some(Value::String(format!("{:?}", error.kind))),
            ));
            None
        }
    }
}

async fn query_agent(
    cfg: &GatewayConfig,
    input: &ChatInput,
    orchestrated: Option<&Value>,
    deadline: Instant,
    trace: &mut Vec<Value>,
) -> Result<Value, UpstreamError> {
    let started = Instant::now();
    let timeout = remaining(deadline).ok_or_else(|| UpstreamError {
        kind: UpstreamKind::Timeout,
        detail: None,
    })?;
    let body = json!({
        "question": input.message,
        "context": build_query_context(input, orchestrated),
    });
    let result = cfg.upstream_post("/api/agent/query", &body, timeout).await;
    match &result {
        Ok(value) => trace.push(trace_entry(
            "sdg",
            "agent.query",
            started,
            value.get("ok").and_then(Value::as_bool).unwrap_or(false),
            value.get("tool").cloned(),
        )),
        Err(error) => trace.push(trace_entry(
            "sdg",
            "agent.query",
            started,
            false,
            Some(Value::String(format!("{:?}", error.kind))),
        )),
    }
    result
}

async fn spatial_agent(
    cfg: &GatewayConfig,
    input: &ChatInput,
    orchestrated: Option<&Value>,
    deadline: Instant,
    trace: &mut Vec<Value>,
) -> Result<Value, UpstreamError> {
    let started = Instant::now();
    let timeout = remaining(deadline).ok_or_else(|| UpstreamError {
        kind: UpstreamKind::Timeout,
        detail: None,
    })?;
    let body = json!({
        "message": input.message,
        "history": parse_history(&input.history, 6),
        "context": build_spatial_context(input, orchestrated),
    });
    let result = cfg.upstream_post("/api/agent/chat", &body, timeout).await;
    match &result {
        Ok(value) => trace.push(trace_entry(
            "sdg.spatial",
            "agent.chat",
            started,
            value.get("ok").and_then(Value::as_bool).unwrap_or(false),
            value.get("engine").cloned(),
        )),
        Err(error) => trace.push(trace_entry(
            "sdg.spatial",
            "agent.chat",
            started,
            false,
            Some(Value::String(format!("{:?}", error.kind))),
        )),
    }
    result
}

async fn kb_agent(
    cfg: &GatewayConfig,
    input: &ChatInput,
    deadline: Instant,
    trace: &mut Vec<Value>,
) -> Result<Value, UpstreamError> {
    let started = Instant::now();
    let timeout = remaining(deadline).ok_or_else(|| UpstreamError {
        kind: UpstreamKind::Timeout,
        detail: None,
    })?;
    let mut body = json!({ "question": input.message });
    if let Some(session) = &input.session_id {
        body["session_id"] = json!(session);
    }
    let result = cfg.upstream_post("/api/kb/ask", &body, timeout).await;
    match &result {
        Ok(value) => trace.push(trace_entry(
            "sdg.knowledge",
            "kb.ask",
            started,
            value.get("ok").and_then(Value::as_bool).unwrap_or(true),
            None,
        )),
        Err(error) => trace.push(trace_entry(
            "sdg.knowledge",
            "kb.ask",
            started,
            false,
            Some(Value::String(format!("{:?}", error.kind))),
        )),
    }
    result
}

async fn web_answer(
    cfg: &GatewayConfig,
    input: &ChatInput,
    deadline: Instant,
    trace: &mut Vec<Value>,
) -> Result<Value, UpstreamError> {
    let started = Instant::now();
    let timeout = remaining(deadline).ok_or_else(|| UpstreamError {
        kind: UpstreamKind::Timeout,
        detail: None,
    })?;
    let result = cfg
        .upstream_post(
            "/api/web/answer",
            &json!({ "question": input.message, "lang": input.lang }),
            timeout,
        )
        .await;
    match &result {
        Ok(value) => trace.push(trace_entry(
            "sdg.web",
            "web.answer",
            started,
            value.get("ok").and_then(Value::as_bool).unwrap_or(true),
            None,
        )),
        Err(error) => trace.push(trace_entry(
            "sdg.web",
            "web.answer",
            started,
            false,
            Some(Value::String(format!("{:?}", error.kind))),
        )),
    }
    result
}

fn query_answer(value: &Value) -> Option<UnifiedAnswer> {
    let ok = value.get("ok").and_then(Value::as_bool).unwrap_or(false);
    if !ok {
        return None;
    }
    let tool = value
        .get("tool")
        .and_then(Value::as_str)
        .map(str::to_string);
    if tool.as_deref() == Some("kb.search") {
        return None;
    }
    let rows: Vec<Value> = value
        .get("rows")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let answer = value
        .get("answer")
        .and_then(Value::as_str)
        .or_else(|| value.get("summary").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| markdown_table(&rows))?;
    let sources = value.get("sources").cloned();
    let slots = value.get("slots").cloned();
    Some(UnifiedAnswer {
        intent: "evaluate".into(),
        route: "evaluate".into(),
        answer,
        cards: if rows.is_empty() {
            Vec::new()
        } else {
            vec![query_card(
                &rows,
                tool.as_deref(),
                slots.as_ref(),
                sources.as_ref(),
            )]
        },
        actions: Vec::new(),
        references: references_from(value),
        trace: Vec::new(),
        tool,
        slots,
        sources,
        engine: None,
    })
}

fn knowledge_answer(value: &Value) -> Option<(String, Vec<Value>, Option<Value>)> {
    let ok = value.get("ok").and_then(Value::as_bool).unwrap_or(true);
    if !ok {
        return None;
    }
    let answer = answer_from_bodies(value)?;
    let sources = value.get("sources").cloned();
    Some((answer, references_from(value), sources))
}

fn web_answer_from(value: &Value) -> Option<(String, Vec<Value>, Option<Value>)> {
    let ok = value.get("ok").and_then(Value::as_bool).unwrap_or(true);
    if !ok {
        return None;
    }
    let answer = value
        .get("answer")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)?;
    let sources = value.get("sources").cloned();
    Some((answer, references_from(value), sources))
}

fn spatial_answer(value: &Value, include_trace: bool) -> Option<UnifiedAnswer> {
    let ok = value.get("ok").and_then(Value::as_bool).unwrap_or(false);
    if !ok {
        return None;
    }
    let answer = value
        .get("reply")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)?;
    let actions = value
        .get("actions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let trace = if include_trace {
        value
            .get("trace")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    Some(UnifiedAnswer {
        intent: "spatial".into(),
        route: "spatial".into(),
        answer,
        cards: Vec::new(),
        actions,
        references: Vec::new(),
        trace,
        tool: None,
        slots: None,
        sources: None,
        engine: value
            .get("engine")
            .and_then(Value::as_str)
            .map(str::to_string),
    })
}

fn intent_of(value: Option<&Value>) -> Option<String> {
    value
        .and_then(|v| string_field(v, &["intent"]))
        .map(str::to_string)
}

fn route_of(value: Option<&Value>) -> Option<String> {
    value
        .and_then(|v| string_field(v, &["route"]))
        .map(str::to_string)
}

async fn compose(cfg: &GatewayConfig, input: &ChatInput) -> Result<UnifiedAnswer, Failure> {
    let deadline = Instant::now() + cfg.request_budget;
    let mut trace: Vec<Value> = Vec::new();
    let mut orchestrated: Option<Value> = None;

    let mode = input.mode;
    if mode == Mode::Auto {
        orchestrated = orchestrate(cfg, input, deadline, &mut trace).await;
    }

    let intent_hint = intent_of(orchestrated.as_ref());
    let route_hint = route_of(orchestrated.as_ref());
    let route_name = intent_hint
        .clone()
        .or_else(|| route_hint.clone())
        .unwrap_or_default();

    // `chat`, `clarify` and `map` are allowed to carry a final reply directly.
    // Do not send those through a tool just because their coarse route says so.
    if mode == Mode::Auto {
        if let (Some(intent), Some(value)) = (intent_hint.as_deref(), orchestrated.as_ref()) {
            if matches!(intent, "chat" | "clarify" | "map") {
                if let Some(answer) = value
                    .get("reply")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    return Ok(UnifiedAnswer {
                        intent: intent.to_string(),
                        route: route_hint.unwrap_or_else(|| "chat".into()),
                        answer: answer.to_string(),
                        cards: Vec::new(),
                        actions: Vec::new(),
                        references: Vec::new(),
                        trace: if input.include_trace {
                            trace
                        } else {
                            Vec::new()
                        },
                        tool: None,
                        slots: None,
                        sources: None,
                        engine: None,
                    });
                }
            }
        }
    }

    // A forced mode wins over the Supervisor's decision. In auto mode the
    // Supervisor decides; if it failed, the fallback is the simple query
    // endpoint (except for an obvious MGCI/spatial question).
    let effective = match mode {
        Mode::Auto => match route_name.as_str() {
            "spatial" => Mode::Spatial,
            "knowledge" => Mode::Knowledge,
            "chat" | "clarify" | "map" => Mode::Web,
            "evaluate" | "explain" => Mode::Query,
            _ if orchestrated.is_none() && looks_spatial(&input.message, &input.context) => {
                Mode::Spatial
            }
            _ => Mode::Query,
        },
        other => other,
    };

    match effective {
        Mode::Spatial => {
            let result =
                spatial_agent(cfg, input, orchestrated.as_ref(), deadline, &mut trace).await;
            match result {
                Ok(value) => {
                    if let Some(answer) = spatial_answer(&value, input.include_trace) {
                        let mut answer = answer;
                        answer.trace.extend(trace);
                        if !input.include_trace {
                            answer.trace.clear();
                        }
                        if intent_hint.is_some() {
                            answer.intent = intent_hint.unwrap_or(answer.intent);
                        }
                        return Ok(answer);
                    }
                    let error = error_from_body(&value)
                        .unwrap_or_else(|| "the spatial agent returned no reply".into());
                    return Err(Failure::new(
                        StatusCode::BAD_GATEWAY,
                        "UPSTREAM_UNAVAILABLE",
                        error,
                    )
                    .with_route(intent_hint, Some("spatial".into()))
                    .with_trace(trace));
                }
                Err(error) => {
                    return Err(upstream_failure(
                        &error,
                        intent_hint.or(Some("spatial".into())),
                        Some("spatial".into()),
                        trace,
                    ));
                }
            }
        }
        Mode::Knowledge => {
            let kb = kb_agent(cfg, input, deadline, &mut trace).await;
            if let Ok(value) = kb {
                if let Some((answer, references, sources)) = knowledge_answer(&value) {
                    return Ok(UnifiedAnswer {
                        intent: intent_hint.unwrap_or_else(|| "knowledge".into()),
                        route: "knowledge".into(),
                        answer,
                        cards: Vec::new(),
                        actions: Vec::new(),
                        references,
                        trace: if input.include_trace {
                            trace
                        } else {
                            Vec::new()
                        },
                        tool: Some("kb.ask".into()),
                        slots: None,
                        sources,
                        engine: None,
                    });
                }
            }
            let web = web_answer(cfg, input, deadline, &mut trace).await;
            return match web {
                Ok(value) => {
                    if let Some((answer, references, sources)) = web_answer_from(&value) {
                        Ok(UnifiedAnswer {
                            intent: intent_hint.unwrap_or_else(|| "knowledge".into()),
                            route: "web".into(),
                            answer,
                            cards: Vec::new(),
                            actions: Vec::new(),
                            references,
                            trace: if input.include_trace {
                                trace
                            } else {
                                Vec::new()
                            },
                            tool: Some("web.answer".into()),
                            slots: None,
                            sources,
                            engine: None,
                        })
                    } else {
                        let error = error_from_body(&value)
                            .unwrap_or_else(|| "the knowledge and web answers were empty".into());
                        Err(
                            Failure::new(StatusCode::BAD_GATEWAY, "UPSTREAM_UNAVAILABLE", error)
                                .with_route(Some("knowledge".into()), Some("web".into()))
                                .with_trace(trace),
                        )
                    }
                }
                Err(error) => Err(upstream_failure(
                    &error,
                    Some("knowledge".into()),
                    Some("web".into()),
                    trace,
                )),
            };
        }
        Mode::Web => {
            let web = web_answer(cfg, input, deadline, &mut trace).await;
            return match web {
                Ok(value) => {
                    if let Some((answer, references, sources)) = web_answer_from(&value) {
                        Ok(UnifiedAnswer {
                            intent: intent_hint.unwrap_or_else(|| "chat".into()),
                            route: "chat".into(),
                            answer,
                            cards: Vec::new(),
                            actions: Vec::new(),
                            references,
                            trace: if input.include_trace {
                                trace
                            } else {
                                Vec::new()
                            },
                            tool: Some("web.answer".into()),
                            slots: None,
                            sources,
                            engine: None,
                        })
                    } else {
                        let error = error_from_body(&value)
                            .unwrap_or_else(|| "the web answer was empty".into());
                        Err(
                            Failure::new(StatusCode::BAD_GATEWAY, "UPSTREAM_UNAVAILABLE", error)
                                .with_route(intent_hint, Some("chat".into()))
                                .with_trace(trace),
                        )
                    }
                }
                Err(error) => Err(upstream_failure(
                    &error,
                    intent_hint.or(Some("chat".into())),
                    Some("chat".into()),
                    trace,
                )),
            };
        }
        Mode::Query | Mode::Auto => {
            let result = query_agent(cfg, input, orchestrated.as_ref(), deadline, &mut trace).await;
            match result {
                Ok(value) => {
                    if let Some(answer) = query_answer(&value) {
                        let mut answer = answer;
                        answer.intent = intent_hint.unwrap_or(answer.intent);
                        answer.route = route_hint.unwrap_or(answer.route);
                        answer.trace = if input.include_trace {
                            trace
                        } else {
                            Vec::new()
                        };
                        return Ok(answer);
                    }
                    let tool = value.get("tool").and_then(Value::as_str);
                    if tool == Some("kb.search") {
                        let kb = kb_agent(cfg, input, deadline, &mut trace).await;
                        if let Ok(kb_value) = kb {
                            if let Some((answer, references, sources)) = knowledge_answer(&kb_value)
                            {
                                return Ok(UnifiedAnswer {
                                    intent: "knowledge".into(),
                                    route: "knowledge".into(),
                                    answer,
                                    cards: Vec::new(),
                                    actions: Vec::new(),
                                    references,
                                    trace: if input.include_trace {
                                        trace
                                    } else {
                                        Vec::new()
                                    },
                                    tool: Some("kb.ask".into()),
                                    slots: None,
                                    sources,
                                    engine: None,
                                });
                            }
                        }
                        let web = web_answer(cfg, input, deadline, &mut trace).await;
                        if let Ok(web_value) = web {
                            if let Some((answer, references, sources)) = web_answer_from(&web_value)
                            {
                                return Ok(UnifiedAnswer {
                                    intent: "knowledge".into(),
                                    route: "web".into(),
                                    answer,
                                    cards: Vec::new(),
                                    actions: Vec::new(),
                                    references,
                                    trace: if input.include_trace {
                                        trace
                                    } else {
                                        Vec::new()
                                    },
                                    tool: Some("web.answer".into()),
                                    slots: None,
                                    sources,
                                    engine: None,
                                });
                            }
                        }
                    }
                    if value.get("ok").and_then(Value::as_bool) == Some(false)
                        && tool == Some("llm.chat")
                    {
                        let web = web_answer(cfg, input, deadline, &mut trace).await;
                        if let Ok(web_value) = web {
                            if let Some((answer, references, sources)) = web_answer_from(&web_value)
                            {
                                return Ok(UnifiedAnswer {
                                    intent: "chat".into(),
                                    route: "chat".into(),
                                    answer,
                                    cards: Vec::new(),
                                    actions: Vec::new(),
                                    references,
                                    trace: if input.include_trace {
                                        trace
                                    } else {
                                        Vec::new()
                                    },
                                    tool: Some("web.answer".into()),
                                    slots: None,
                                    sources,
                                    engine: None,
                                });
                            }
                        }
                    }
                    let error = error_from_body(&value)
                        .unwrap_or_else(|| "the SDG query agent returned no answer".into());
                    Err(
                        Failure::new(StatusCode::BAD_GATEWAY, "UPSTREAM_UNAVAILABLE", error)
                            .with_route(intent_hint, route_hint)
                            .with_trace(trace),
                    )
                }
                Err(error) => Err(upstream_failure(&error, intent_hint, route_hint, trace)),
            }
        }
    }
}

fn success_body(input: &ChatInput, answer: UnifiedAnswer, elapsed: Duration) -> Value {
    let mut body = json!({
        "ok": true,
        "request_id": input.request_id,
        "session_id": input.session_id,
        "intent": answer.intent,
        "route": answer.route,
        "answer": answer.answer,
        "answer_format": "markdown",
        "cards": if input.include_cards { answer.cards } else { Vec::new() },
        "actions": answer.actions,
        "references": answer.references,
        "trace": if input.include_trace { answer.trace } else { Vec::new() },
        "elapsed_ms": elapsed.as_millis() as u64,
        "error": Value::Null,
    });
    if let Some(tool) = answer.tool {
        body["tool"] = json!(tool);
    }
    if let Some(slots) = answer.slots {
        body["slots"] = slots;
    }
    if let Some(sources) = answer.sources {
        body["sources"] = sources;
    }
    if let Some(engine) = answer.engine {
        body["engine"] = json!(engine);
    }
    body
}

fn success_response(input: &ChatInput, answer: UnifiedAnswer, elapsed: Duration) -> Response {
    json_response(
        StatusCode::OK,
        success_body(input, answer, elapsed),
    )
}

fn failure_body(
    failure: &Failure,
    request_id: &str,
    session_id: Option<&str>,
    include_trace: bool,
    elapsed: Duration,
) -> Value {
    json!({
        "ok": false,
        "request_id": request_id,
        "session_id": session_id,
        "intent": failure.intent,
        "route": failure.route,
        "answer": Value::Null,
        "answer_format": "markdown",
        "cards": [],
        "actions": [],
        "references": [],
        "trace": if include_trace { failure.trace.clone() } else { Vec::new() },
        "elapsed_ms": elapsed.as_millis() as u64,
        "error": { "code": failure.code, "message": failure.message },
    })
}

fn failure_response(
    failure: Failure,
    request_id: &str,
    session_id: Option<&str>,
    include_trace: bool,
    elapsed: Duration,
) -> Response {
    let status = failure.status;
    let body = failure_body(
        &failure,
        request_id,
        session_id,
        include_trace,
        elapsed,
    );
    json_response(status, body)
}

fn json_response(status: StatusCode, body: Value) -> Response {
    let mut response = (status, Json(body)).into_response();
    response
        .headers_mut()
        .insert("Cache-Control", HeaderValue::from_static("no-store"));
    response
}

async fn handle_chat(
    cfg: Arc<GatewayConfig>,
    headers: HeaderMap,
    body: Result<Json<Value>, JsonRejection>,
    forced_mode: Option<Mode>,
) -> Response {
    let started = Instant::now();
    let body = match body {
        Ok(Json(value)) => value,
        Err(rejection) => {
            return failure_response(
                Failure::new(
                    rejection.status(),
                    "INVALID_REQUEST",
                    "request body is not valid JSON",
                ),
                &generated_request_id(),
                None,
                false,
                started.elapsed(),
            );
        }
    };
    let request_id = request_id_of(&body).unwrap_or_else(generated_request_id);
    if !cfg.authorized(&headers) {
        tracing::warn!(request_id = %request_id, "SDG gateway request without a valid integration key");
        return failure_response(
            Failure::new(
                StatusCode::UNAUTHORIZED,
                "UNAUTHORIZED",
                "a valid X-SDG-Integration-Key is required",
            ),
            &request_id,
            None,
            false,
            started.elapsed(),
        );
    }
    let input = match parse_chat_input(&body, forced_mode) {
        Ok(input) => input,
        Err(message) => {
            return failure_response(
                Failure::new(StatusCode::BAD_REQUEST, "INVALID_REQUEST", message),
                &request_id,
                None,
                false,
                started.elapsed(),
            );
        }
    };
    let include_trace = input.include_trace;
    let session_id = input.session_id.clone();
    match compose(&cfg, &input).await {
        Ok(answer) => {
            let elapsed = started.elapsed();
            tracing::info!(
                request_id = %request_id,
                route = %answer.route,
                elapsed_ms = elapsed.as_millis() as u64,
                "SDG gateway chat succeeded"
            );
            success_response(&input, answer, elapsed)
        }
        Err(failure) => {
            let elapsed = started.elapsed();
            tracing::warn!(
                request_id = %request_id,
                status = %failure.status,
                code = %failure.code,
                elapsed_ms = elapsed.as_millis() as u64,
                "SDG gateway chat failed"
            );
            failure_response(
                failure,
                &request_id,
                session_id.as_deref(),
                include_trace,
                elapsed,
            )
        }
    }
}

async fn healthz(State(cfg): State<Arc<GatewayConfig>>) -> Response {
    let probe = cfg.health_upstream().await;
    match probe {
        Ok(upstream) => {
            let model = upstream.get("model").and_then(Value::as_str);
            let enabled = upstream.get("enabled").and_then(Value::as_bool);
            let mut body = json!({
                "ok": true,
                "service": SERVICE_NAME,
                "upstream": {
                    "ok": true,
                    "local_mode": cfg.upstream_cookie.is_none()
                        && cfg.upstream_api_key.is_none()
                        && cfg.upstream_bearer_token.is_none(),
                },
            });
            if let Some(model) = model {
                body["upstream"]["model"] = json!(model);
            }
            if let Some(enabled) = enabled {
                body["upstream"]["llm_enabled"] = json!(enabled);
            }
            json_response(StatusCode::OK, body)
        }
        Err(error) => {
            tracing::warn!(kind = ?error.kind, "SDG gateway upstream health probe failed");
            json_response(
                StatusCode::SERVICE_UNAVAILABLE,
                json!({
                    "ok": false,
                    "service": SERVICE_NAME,
                    "upstream": { "ok": false },
                    "error": {
                        "code": if error.kind == UpstreamKind::Unauthorized { "UNAUTHORIZED" } else { "UPSTREAM_UNAVAILABLE" },
                        "message": "the 239 Agent upstream is not reachable from the gateway",
                    },
                }),
            )
        }
    }
}

async fn chat(
    State(cfg): State<Arc<GatewayConfig>>,
    headers: HeaderMap,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    handle_chat(cfg, headers, body, None).await
}

async fn query(
    State(cfg): State<Arc<GatewayConfig>>,
    headers: HeaderMap,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    handle_chat(cfg, headers, body, Some(Mode::Query)).await
}

/// Build the router. Mount this on the 239 host; it is not a general model
/// endpoint and refuses requests without an integration key.
pub fn router(cfg: Arc<GatewayConfig>) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/api/integrations/agent/chat", post(chat))
        .route("/api/integrations/agent/query", post(query))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .with_state(cfg)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{header, Request};
    use axum::routing::post;
    use http_body_util::BodyExt;
    use std::sync::{Arc, Mutex};
    use tower::ServiceExt;

    const KEY: &str = "test-integration-key-123";

    #[derive(Clone, Default)]
    struct Seen {
        calls: Arc<Mutex<Vec<(String, Value)>>>,
    }

    impl Seen {
        fn record(&self, path: &str, body: &Value) {
            self.calls
                .lock()
                .unwrap()
                .push((path.to_string(), body.clone()));
        }
        fn paths(&self) -> Vec<String> {
            self.calls
                .lock()
                .unwrap()
                .iter()
                .map(|(path, _)| path.clone())
                .collect()
        }
    }

    fn test_config(upstream: String) -> GatewayConfig {
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(2))
            .redirect(Policy::none())
            .no_proxy()
            .build()
            .unwrap();
        GatewayConfig {
            upstream,
            client,
            api_keys: vec![KEY.into()],
            upstream_cookie: None,
            upstream_api_key: None,
            upstream_bearer_token: None,
            request_budget: Duration::from_secs(5),
            orchestrate_timeout: Duration::from_secs(2),
            health_timeout: Duration::from_secs(2),
            bind: "127.0.0.1:0".into(),
            max_message_chars: MAX_MESSAGE_CHARS,
        }
    }

    async fn spawn_mock(router: Router) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        format!("http://{addr}")
    }

    fn post_json(uri: &str, body: Value) -> Request<Body> {
        Request::builder()
            .method("POST")
            .uri(uri)
            .header(header::CONTENT_TYPE, "application/json")
            .header(INTEGRATION_KEY_HEADER, KEY)
            .body(Body::from(body.to_string()))
            .unwrap()
    }

    async fn send(router: &Router, request: Request<Body>) -> (StatusCode, Value) {
        let response = router.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, body)
    }

    // The compose tests call the public HTTP surface and a real (but local)
    // upstream mock. This exercises the JSON field differences that caused the
    // original integration problems (`question` vs `message`, etc.).
    #[tokio::test]
    async fn evaluation_uses_orchestrate_then_query_and_builds_a_table_card() {
        let seen = Seen::default();
        let seen_for_orchestrate = seen.clone();
        let seen_for_query = seen.clone();
        let upstream = spawn_mock(
            Router::new()
                .route(
                    "/api/agent/orchestrate",
                    post(move |Json(body): Json<Value>| {
                        let seen = seen_for_orchestrate.clone();
                        async move {
                            seen.record("/api/agent/orchestrate", &body);
                            Json(json!({
                                "ok": true,
                                "intent": "evaluate",
                                "route": "evaluate",
                                "country": "墨西哥",
                                "goal": "3",
                                "from": 2024,
                                "to": 2024,
                                "codes": [],
                                "reply": ""
                            }))
                        }
                    }),
                )
                .route(
                    "/api/agent/query",
                    post(move |Json(body): Json<Value>| {
                        let seen = seen_for_query.clone();
                        async move {
                            seen.record("/api/agent/query", &body);
                            Json(json!({
                                "ok": true,
                                "tool": "database.summary",
                                "slots": { "country": "墨西哥", "goal": "3", "year": 2024 },
                                "rows": [{ "goal": "3", "score": 73.7 }],
                                "summary": "墨西哥 2024 年 SDG 3 得分为 73.7。",
                                "sources": ["数据管理后台指标值"]
                            }))
                        }
                    }),
                ),
        )
        .await;

        let gateway = router(Arc::new(test_config(upstream)));
        let (status, body) = send(
            &gateway,
            post_json(
                "/api/integrations/agent/chat",
                json!({
                    "request_id": "req-test-1",
                    "message": "墨西哥2024年SDG3得分多少？",
                    "context": {},
                    "options": { "include_cards": true }
                }),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["ok"], true);
        assert_eq!(body["request_id"], "req-test-1");
        assert_eq!(body["answer"], "墨西哥 2024 年 SDG 3 得分为 73.7。");
        assert_eq!(body["cards"][0]["type"], "table");
        assert_eq!(body["cards"][0]["rows"][0]["score"], 73.7);
        assert_eq!(
            seen.paths(),
            vec!["/api/agent/orchestrate", "/api/agent/query"]
        );
        let query_body = seen
            .calls
            .lock()
            .unwrap()
            .iter()
            .find(|(path, _)| path == "/api/agent/query")
            .unwrap()
            .1
            .clone();
        assert_eq!(query_body["question"], "墨西哥2024年SDG3得分多少？");
        assert_eq!(query_body["context"]["country"], "MEX");
        assert_eq!(query_body["context"]["goal"], "3");
        assert_eq!(query_body["context"]["year"], 2024);
    }

    #[tokio::test]
    async fn spatial_uses_message_and_iso_context() {
        let seen = Seen::default();
        let seen_for_chat = seen.clone();
        let upstream = spawn_mock(
            Router::new()
                .route(
                    "/api/agent/orchestrate",
                    post(|| async {
                        Json(json!({
                            "ok": true,
                            "intent": "spatial",
                            "route": "spatial",
                            "country": "蒙古",
                            "from": 2020,
                            "to": 2020,
                            "reply": ""
                        }))
                    }),
                )
                .route(
                    "/api/agent/chat",
                    post(move |Json(body): Json<Value>| {
                        let seen = seen_for_chat.clone();
                        async move {
                            seen.record("/api/agent/chat", &body);
                            Json(json!({
                                "ok": true,
                                "reply": "蒙古2020年MGCI为0.6986。",
                                "actions": [{ "type": "layer", "action": "layer" }],
                                "trace": [{ "tool": "compute_mgci" }],
                                "engine": "llm"
                            }))
                        }
                    }),
                ),
        )
        .await;
        let gateway = router(Arc::new(test_config(upstream)));
        let (status, body) = send(
            &gateway,
            post_json(
                "/api/integrations/agent/chat",
                json!({
                    "message": "蒙古2020年的山区绿地覆盖情况",
                    "context": { "threshold": 0.2 },
                    "options": { "include_trace": true }
                }),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["answer"], "蒙古2020年MGCI为0.6986。");
        assert_eq!(body["actions"][0]["action"], "layer");
        assert_eq!(body["engine"], "llm");
        assert_eq!(body["trace"][0]["tool"], "compute_mgci");
        let chat_body = &seen.calls.lock().unwrap()[0].1;
        assert_eq!(chat_body["message"], "蒙古2020年的山区绿地覆盖情况");
        assert_eq!(chat_body["context"]["iso"], "MNG");
        assert_eq!(chat_body["context"]["year"], 2020);
        assert_eq!(chat_body["context"]["threshold"], 0.2);
    }

    #[tokio::test]
    async fn knowledge_uses_kb_when_it_answers() {
        let calls = Seen::default();
        let calls_for_kb = calls.clone();
        let calls_for_orchestrate = calls.clone();
        let upstream = spawn_mock(
            Router::new()
                .route(
                    "/api/agent/orchestrate",
                    post(move |Json(body): Json<Value>| {
                        let seen = calls_for_orchestrate.clone();
                        async move {
                            seen.record("/api/agent/orchestrate", &body);
                            Json(json!({
                                "ok": true,
                                "intent": "knowledge",
                                "route": "knowledge",
                                "reply": ""
                            }))
                        }
                    }),
                )
                .route(
                    "/api/kb/ask",
                    post(move |Json(body): Json<Value>| {
                        let seen = calls_for_kb.clone();
                        async move {
                            seen.record("/api/kb/ask", &body);
                            Json(json!({
                                "ok": true,
                                "answer": "知识库回答",
                                "sources": ["指标定义"]
                            }))
                        }
                    }),
                )
                .route("/api/web/answer", post(|| async { Json(json!({})) })),
        )
        .await;
        let gateway = router(Arc::new(test_config(upstream)));
        let (_, body) = send(
            &gateway,
            post_json(
                "/api/integrations/agent/chat",
                json!({ "message": "SDG 6 是什么？", "lang": "zh" }),
            ),
        )
        .await;
        assert_eq!(body["answer"], "知识库回答");
        assert_eq!(body["references"][0]["title"], "指标定义");
        assert_eq!(calls.paths(), vec!["/api/agent/orchestrate", "/api/kb/ask"]);
    }

    #[tokio::test]
    async fn knowledge_falls_back_to_web_when_kb_is_unavailable() {
        let calls = Seen::default();
        let calls_for_web = calls.clone();
        let upstream = spawn_mock(
            Router::new()
                .route(
                    "/api/agent/orchestrate",
                    post(|| async {
                        Json(json!({
                            "ok": true,
                            "intent": "knowledge",
                            "route": "knowledge",
                            "reply": ""
                        }))
                    }),
                )
                .route(
                    "/api/kb/ask",
                    post(|| async {
                        (
                            StatusCode::BAD_GATEWAY,
                            Json(json!({ "ok": false, "error": "kb_down" })),
                        )
                    }),
                )
                .route(
                    "/api/web/answer",
                    post(move |Json(body): Json<Value>| {
                        let seen = calls_for_web.clone();
                        async move {
                            seen.record("/api/web/answer", &body);
                            Json(json!({ "ok": true, "answer": "网页回答" }))
                        }
                    }),
                ),
        )
        .await;
        let gateway = router(Arc::new(test_config(upstream)));
        let (status, body) = send(
            &gateway,
            post_json(
                "/api/integrations/agent/chat",
                json!({ "message": "SDG 6 是什么？", "lang": "zh" }),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["answer"], "网页回答");
        assert_eq!(calls.paths(), vec!["/api/web/answer"]);
    }

    #[tokio::test]
    async fn orchestrate_failure_falls_back_to_query() {
        let upstream = spawn_mock(
            Router::new()
                .route(
                    "/api/agent/orchestrate",
                    post(|| async {
                        (
                            StatusCode::INTERNAL_SERVER_ERROR,
                            Json(json!({ "error": "boom" })),
                        )
                    }),
                )
                .route(
                    "/api/agent/query",
                    post(|| async {
                        Json(json!({
                            "ok": true,
                            "tool": "database.summary",
                            "rows": [{ "goal": "3", "score": 73.7 }],
                            "summary": "找到结果"
                        }))
                    }),
                ),
        )
        .await;
        let gateway = router(Arc::new(test_config(upstream)));
        let (status, body) = send(
            &gateway,
            post_json(
                "/api/integrations/agent/chat",
                json!({ "message": "墨西哥2024年SDG3得分多少？" }),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["ok"], true);
        assert_eq!(body["answer"], "找到结果");
    }

    #[tokio::test]
    async fn the_gateway_requires_a_key_and_health_is_public() {
        let upstream = spawn_mock(Router::new().route(
            "/api/llm/status",
            get(|| async { Json(json!({ "enabled": true, "model": "mock-model" })) }),
        ))
        .await;
        let gateway = router(Arc::new(test_config(upstream)));

        let unauthorized = Request::builder()
            .method("POST")
            .uri("/api/integrations/agent/chat")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({ "message": "hi" }).to_string()))
            .unwrap();
        let (status, body) = send(&gateway, unauthorized).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(body["ok"], false);
        assert_eq!(body["error"]["code"], "UNAUTHORIZED");

        let request = Request::builder()
            .method("GET")
            .uri("/healthz")
            .body(Body::empty())
            .unwrap();
        let (status, body) = send(&gateway, request).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["ok"], true);
        assert_eq!(body["upstream"]["model"], "mock-model");
    }

    #[tokio::test]
    async fn a_missing_message_is_rejected_before_the_upstream_is_called() {
        let upstream = spawn_mock(Router::new()).await;
        let gateway = router(Arc::new(test_config(upstream)));
        let (status, body) = send(
            &gateway,
            post_json("/api/integrations/agent/chat", json!({ "context": {} })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"]["code"], "INVALID_REQUEST");
    }

    #[tokio::test]
    async fn a_timeout_is_reported_as_agent_timeout() {
        let upstream = spawn_mock(
            Router::new()
                .route(
                    "/api/agent/query",
                    post(|| async {
                        tokio::time::sleep(Duration::from_millis(300)).await;
                        Json(json!({ "ok": true, "summary": "late" }))
                    }),
                )
                .route(
                    "/api/agent/orchestrate",
                    post(|| async {
                        Json(json!({ "ok": true, "intent": "evaluate", "route": "evaluate" }))
                    }),
                ),
        )
        .await;
        let mut config = test_config(upstream);
        config.request_budget = Duration::from_millis(80);
        config.orchestrate_timeout = Duration::from_millis(80);
        let gateway = router(Arc::new(config));
        let (status, body) = send(
            &gateway,
            post_json(
                "/api/integrations/agent/chat",
                json!({ "message": "墨西哥2024年SDG3得分多少？" }),
            ),
        )
        .await;
        assert!(
            matches!(
                status,
                StatusCode::REQUEST_TIMEOUT | StatusCode::GATEWAY_TIMEOUT
            ),
            "unexpected status {status}: {body}"
        );
        assert_eq!(body["error"]["code"], "AGENT_TIMEOUT");
    }

    #[tokio::test]
    async fn a_supervisor_chat_reply_is_returned_without_a_tool_call() {
        let upstream = spawn_mock(Router::new().route(
            "/api/agent/orchestrate",
            post(|| async {
                Json(json!({
                    "ok": true,
                    "intent": "chat",
                    "route": "chat",
                    "reply": "可以直接展示的回答"
                }))
            }),
        ))
        .await;
        let gateway = router(Arc::new(test_config(upstream)));
        let (status, body) = send(
            &gateway,
            post_json(
                "/api/integrations/agent/chat",
                json!({ "message": "普通对话" }),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["answer"], "可以直接展示的回答");
        assert_eq!(body["route"], "chat");
        assert!(body.get("tool").is_none());
    }

    #[tokio::test]
    async fn an_evaluation_kb_placeholder_is_followed_by_the_kb() {
        let seen = Seen::default();
        let seen_for_orchestrate = seen.clone();
        let seen_for_query = seen.clone();
        let seen_for_kb = seen.clone();
        let upstream = spawn_mock(
            Router::new()
                .route(
                    "/api/agent/orchestrate",
                    post(move |Json(body): Json<Value>| {
                        let seen = seen_for_orchestrate.clone();
                        async move {
                            seen.record("/api/agent/orchestrate", &body);
                            Json(json!({
                                "ok": true,
                                "intent": "evaluate",
                                "route": "evaluate",
                                "reply": ""
                            }))
                        }
                    }),
                )
                .route(
                    "/api/agent/query",
                    post(move |Json(body): Json<Value>| {
                        let seen = seen_for_query.clone();
                        async move {
                            seen.record("/api/agent/query", &body);
                            Json(json!({
                                "ok": true,
                                "tool": "kb.search",
                                "note": "知识库检索由现有 /api/kb 链路执行"
                            }))
                        }
                    }),
                )
                .route(
                    "/api/kb/ask",
                    post(move |Json(body): Json<Value>| {
                        let seen = seen_for_kb.clone();
                        async move {
                            seen.record("/api/kb/ask", &body);
                            Json(json!({
                                "ok": true,
                                "answer": "指标口径由知识库解释",
                                "sources": ["指标定义"]
                            }))
                        }
                    }),
                ),
        )
        .await;
        let gateway = router(Arc::new(test_config(upstream)));
        let (status, body) = send(
            &gateway,
            post_json(
                "/api/integrations/agent/chat",
                json!({ "message": "SDG 3.2.1 的口径是什么？" }),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["answer"], "指标口径由知识库解释");
        assert_eq!(body["route"], "knowledge");
        assert_eq!(
            seen.paths(),
            vec!["/api/agent/orchestrate", "/api/agent/query", "/api/kb/ask"]
        );
    }
}
