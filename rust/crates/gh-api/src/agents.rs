//! External Agent nodes.
//!
//! A GeoHarness deployment can speak to one or more agent services through a
//! small, uniform HTTP contract derived from the Geo-SDG 239 integration: a
//! JSON POST with `message`, `context`, `history` and `options`, returning
//! `answer`, optional cards/actions and a tool trace. The Geo-SDG 239 adapter
//! (`sdg_239`) runs in-process in Rust GeoHarness: it composes the 239
//! Supervisor, evaluation, spatial, knowledge and web routes using the current
//! `X-API-Key` + `Authorization: Bearer <SSO token>` dual-credential contract.
//! The `gh-sdg-gateway` crate still supplies the composition and remains
//! available as a standalone sidecar for older deployments.
//!
//! Nodes are configured through `GH_AGENT_NODES` (multiple entries), the
//! single-node convenience `GH_SDG_GATEWAY_URL` / `GH_SDG_GATEWAY_KEY` pair,
//! or the Settings → Network cards for the 239 SDG and 240 satellite
//! integrations. Settings-node URLs live in `agent-slots.json` beside the state
//! file; their keys and SSO tokens live in a separate 0600 file under the
//! secrets directory. Secret values are never persisted in the state file and
//! are never returned by `/api/agents` or `/api/agent/config/{slot}`.
//!
//! This module owns:
//!   * the node registry and its health cache,
//!   * capability/region routing and bounded failover,
//!   * user-or-integration-key authentication,
//!   * session namespace isolation for 239's per-session slot memory,
//!   * `/api/agents`, `/api/agent/chat`, `/api/agent/query` and
//!     `/api/agents/{id}/check`,
//!   * `/api/agent/config/{slot}` for the two settings-page integrations.
//!   * the low-level 239 capability mirror is in `crate::sdg`.
//!
//! Persisted multi-step agent work lives in `agent_tasks`.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use gh_core::Role;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::auth;
use crate::error::ApiError;
use crate::store::Shared;

pub const INTEGRATION_HEADER: &str = "x-gh-integration-key";
pub const NODE_KEY_HEADER: &str = "x-sdg-integration-key";

const DEFAULT_NODE_TIMEOUT_MS: u64 = 120_000;
const DEFAULT_HEALTH_TIMEOUT_MS: u64 = 5_000;
const DEFAULT_CHAT_DEADLINE_MS: u64 = 130_000;
const DEFAULT_STEP_DEADLINE_MS: u64 = 240_000;
const DEFAULT_MAX_ATTEMPTS: usize = 2;
const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_MESSAGE_CHARS: usize = 20_000;

const SDG_DIRECT_KIND: &str = "sdg_239";
const SDG_CAPABILITIES: &[&str] = &[
    "agent.chat",
    "sdg.chat",
    "sdg.evaluate",
    "sdg.spatial",
    "sdg.knowledge",
    "sdg.web",
];

/// The two integrations edited from the Network settings page. Non-secret
/// endpoint config lives in a small file beside the state file; credentials
/// live in a separate 0600 file under the secrets directory.
const AGENT_SLOTS_FILE: &str = "agent-slots.json";
const AGENT_CREDENTIALS_FILE: &str = "agent-node-credentials.json";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AgentSlot {
    Sdg,
    Satellite,
}

impl AgentSlot {
    fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "sdg" => Some(Self::Sdg),
            "satellite" => Some(Self::Satellite),
            _ => None,
        }
    }

    fn key(self) -> &'static str {
        match self {
            Self::Sdg => "sdg",
            Self::Satellite => "satellite",
        }
    }

    fn id(self) -> &'static str {
        match self {
            Self::Sdg => "sdg-239",
            Self::Satellite => "sat-240",
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Sdg => "Geo-SDG 239",
            Self::Satellite => "Satellite 240",
        }
    }

    fn kind(self) -> &'static str {
        match self {
            Self::Sdg => SDG_DIRECT_KIND,
            Self::Satellite => "satellite_external",
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct SlotConfig {
    #[serde(default)]
    url: Option<String>,
    #[serde(default, rename = "agentId", alias = "agent_id")]
    agent_id: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct AgentSecret {
    #[serde(default, rename = "apiKey", alias = "api_key")]
    api_key: Option<String>,
    #[serde(default, rename = "bearerToken", alias = "bearer_token")]
    bearer_token: Option<String>,
    /// Expiry (Unix seconds) and display identity reported by the 239 SSO
    /// authorization popup. They are metadata for the settings page, not
    /// credentials; the file itself remains 0600.
    #[serde(default, rename = "bearerExpiresAt", alias = "bearer_expires_at")]
    bearer_expires_at: Option<i64>,
    #[serde(default, rename = "bearerUser", alias = "bearer_user")]
    bearer_user: Option<String>,
}

/// Credentials and topology for one remote agent service.
#[derive(Clone, Debug)]
pub struct AgentNode {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub base_url: String,
    pub chat_path: String,
    pub health_path: String,
    pub capabilities: Vec<String>,
    pub api_key_env: Option<String>,
    pub api_key: Option<String>,
    pub header: String,
    /// Optional `Authorization: Bearer <token>` source for platforms that need
    /// both an app key and a short-lived SSO business token (for example the
    /// 240 satellite agent's external API). The file form lets an operator
    /// refresh a short-lived token without restarting the server.
    pub bearer_token_env: Option<String>,
    pub bearer_token_file: Option<String>,
    /// In-memory token for persisted settings nodes; never serialized to the
    /// state file or returned by `/api/agents`.
    pub bearer_token: Option<String>,
    /// Default upstream agent identifier for adapters that support several
    /// agents (240 uses `satellite` and `enso`).
    pub upstream_agent: Option<String>,
    pub timeout: Duration,
    pub max_concurrency: usize,
    pub enabled: bool,
    pub region: Option<String>,
    pub tags: Vec<String>,
    pub description: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawAgentNode {
    id: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    capabilities: Vec<String>,
    #[serde(default, alias = "chatPath")]
    chat_path: Option<String>,
    #[serde(default, alias = "healthPath")]
    health_path: Option<String>,
    #[serde(default, alias = "apiKeyEnv")]
    api_key_env: Option<String>,
    #[serde(default, alias = "apiKey")]
    api_key: Option<String>,
    #[serde(default)]
    header: Option<String>,
    #[serde(default, alias = "bearerTokenEnv")]
    bearer_token_env: Option<String>,
    #[serde(default, alias = "bearerTokenFile")]
    bearer_token_file: Option<String>,
    #[serde(default, alias = "upstreamAgent")]
    upstream_agent: Option<String>,
    #[serde(default, alias = "timeoutMs")]
    timeout_ms: Option<u64>,
    #[serde(default, alias = "maxConcurrency")]
    max_concurrency: Option<usize>,
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    region: Option<String>,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    description: Option<String>,
}

impl AgentNode {
    /// The key is resolved on each call so a deployment can rotate it with a
    /// restart (or an external secret injection) without rewriting state.
    pub fn api_key(&self) -> Option<String> {
        if let Some(variable) = &self.api_key_env {
            if let Ok(value) = std::env::var(variable) {
                let value = value.trim();
                if !value.is_empty() {
                    return Some(value.to_string());
                }
            }
        }
        self.api_key
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    }

    pub fn is_satellite(&self) -> bool {
        self.kind == "satellite_external"
    }

    pub fn is_sdg_direct(&self) -> bool {
        self.kind == SDG_DIRECT_KIND
    }

    /// Resolve the SSO bearer token for adapters that need one. A token file is
    /// read on each call so a rotating-token helper can replace it without a
    /// restart; an environment variable wins when both are configured. Both the
    /// 239 direct adapter and the 240 satellite adapter use this token.
    pub fn bearer_token(&self) -> Option<String> {
        if let Some(variable) = &self.bearer_token_env {
            if let Ok(value) = std::env::var(variable) {
                let value = value.trim();
                if !value.is_empty() {
                    return Some(value.to_string());
                }
            }
        }
        if let Some(path) = self
            .bearer_token_file
            .as_deref()
            .map(str::trim)
            .filter(|path| !path.is_empty())
        {
            if let Ok(value) = std::fs::read_to_string(path) {
                let value = value.trim();
                if !value.is_empty() {
                    return Some(value.to_string());
                }
            }
        }
        self.bearer_token
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    }

    pub fn chat_url(&self) -> String {
        format!(
            "{}{}",
            self.base_url.trim_end_matches('/'),
            ensure_leading_slash(&self.chat_path)
        )
    }

    pub fn health_url(&self) -> String {
        format!(
            "{}{}",
            self.base_url.trim_end_matches('/'),
            ensure_leading_slash(&self.health_path)
        )
    }
}

/// Who is calling an agent endpoint. The owner is persisted with async tasks;
/// `session_prefix` namespaces 239's per-session slot memory so two users who
/// happen to send the same browser session id never share slots.
#[derive(Clone, Debug)]
pub(crate) struct Principal {
    pub owner: String,
    pub actor: String,
    pub name: Option<String>,
    pub is_service: bool,
    pub is_admin: bool,
}

impl Principal {
    pub fn session_prefix(&self) -> String {
        if self.is_service {
            format!("svc:{}", self.actor)
        } else {
            format!("user:{}", self.actor)
        }
    }

    pub fn session_namespace(&self) -> String {
        format!("gh:{}:", self.session_prefix())
    }

    pub fn can_see_task(&self, task: &Value) -> bool {
        self.is_admin || task.get("owner").and_then(Value::as_str) == Some(self.owner.as_str())
    }
}

#[derive(Clone, Debug)]
pub(crate) struct NodeHealth {
    pub ok: bool,
    pub latency_ms: u64,
    pub checked_at: String,
    pub error: Option<String>,
}

static HEALTH: OnceLock<Mutex<HashMap<String, NodeHealth>>> = OnceLock::new();
static NODE_CURSOR: AtomicUsize = AtomicUsize::new(0);

fn health_map() -> &'static Mutex<HashMap<String, NodeHealth>> {
    HEALTH.get_or_init(|| Mutex::new(HashMap::new()))
}

fn update_health(node_id: &str, ok: bool, latency_ms: u64, error: Option<String>) {
    if let Ok(mut map) = health_map().lock() {
        map.insert(
            node_id.to_string(),
            NodeHealth {
                ok,
                latency_ms,
                checked_at: gh_core::now_iso(),
                error,
            },
        );
    }
}

fn health_snapshot(node_id: &str) -> Option<NodeHealth> {
    health_map()
        .lock()
        .ok()
        .and_then(|map| map.get(node_id).cloned())
}

fn clear_health(node_id: &str) {
    if let Ok(mut map) = health_map().lock() {
        map.remove(node_id);
    }
}

fn ensure_leading_slash(path: &str) -> String {
    if path.starts_with('/') {
        path.to_string()
    } else {
        format!("/{path}")
    }
}

fn normalize_base(url: &str, chat_path: &str) -> String {
    let mut base = url.trim().trim_end_matches('/').to_string();
    let path = ensure_leading_slash(chat_path);
    if base.ends_with(&path) {
        base.truncate(base.len().saturating_sub(path.len()));
    }
    base.trim_end_matches('/').to_string()
}

fn normalize_capabilities(mut capabilities: Vec<String>, kind: &str) -> Vec<String> {
    capabilities = capabilities
        .into_iter()
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .collect();
    if capabilities.is_empty() {
        if kind == "sdg_gateway" || kind == SDG_DIRECT_KIND {
            capabilities = SDG_CAPABILITIES
                .iter()
                .map(|value| (*value).to_string())
                .collect();
        } else if kind == "satellite_external" {
            capabilities = vec!["agent.chat".into(), "satellite.chat".into()];
        } else {
            capabilities.push("agent.chat".into());
        }
    }
    if !capabilities.iter().any(|value| value == "agent.chat") {
        capabilities.push("agent.chat".into());
    }
    capabilities.sort();
    capabilities.dedup();
    capabilities
}

fn valid_node_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

fn parse_node(raw: RawAgentNode) -> Result<AgentNode, String> {
    if !valid_node_id(&raw.id) {
        return Err(format!(
            "agent node id {:?} must be 1-64 characters of letters, digits, '-', '_' or '.'",
            raw.id
        ));
    }
    if raw.url.trim().is_empty() {
        return Err(format!("agent node {} has no url", raw.id));
    }
    if !(raw.url.starts_with("http://") || raw.url.starts_with("https://")) {
        return Err(format!(
            "agent node {} url must start with http:// or https://",
            raw.id
        ));
    }
    let kind = match raw.kind.as_deref().map(str::trim).unwrap_or("") {
        "" => "http_agent".to_string(),
        "satellite" | "satellite_external" => "satellite_external".to_string(),
        other => other.to_string(),
    };
    let satellite = kind == "satellite_external";
    let sdg_direct = kind == SDG_DIRECT_KIND;
    let chat_path = raw.chat_path.unwrap_or_else(|| {
        if sdg_direct {
            "/api/agent/query".into()
        } else if satellite {
            "/api/v1/agent/external/chat".into()
        } else {
            "/api/integrations/agent/chat".into()
        }
    });
    let health_path = raw.health_path.unwrap_or_else(|| {
        if sdg_direct {
            "/api/agent/status".into()
        } else if satellite {
            "/api/v1/agent/external/openapi.json".into()
        } else {
            "/healthz".into()
        }
    });
    let base_url = normalize_base(&raw.url, &chat_path);
    let header = raw
        .header
        .unwrap_or_else(|| {
            if satellite {
                "x-external-app-key".to_string()
            } else if sdg_direct {
                "x-api-key".to_string()
            } else {
                NODE_KEY_HEADER.to_string()
            }
        })
        .trim()
        .to_ascii_lowercase();
    if header.is_empty() {
        return Err(format!("agent node {} has an empty auth header", raw.id));
    }
    Ok(AgentNode {
        id: raw.id.clone(),
        name: raw.name.unwrap_or_else(|| raw.id.clone()),
        kind: kind.clone(),
        base_url,
        chat_path,
        health_path,
        capabilities: normalize_capabilities(raw.capabilities, &kind),
        api_key_env: raw.api_key_env,
        api_key: raw.api_key,
        header,
        bearer_token_env: raw.bearer_token_env,
        bearer_token_file: raw.bearer_token_file,
        bearer_token: None,
        upstream_agent: raw.upstream_agent,
        timeout: Duration::from_millis(raw.timeout_ms.unwrap_or(DEFAULT_NODE_TIMEOUT_MS).max(100)),
        max_concurrency: raw.max_concurrency.unwrap_or(4).max(1),
        enabled: raw.enabled.unwrap_or(true),
        region: raw.region.filter(|v| !v.trim().is_empty()),
        tags: raw
            .tags
            .into_iter()
            .map(|tag| tag.trim().to_string())
            .filter(|tag| !tag.is_empty())
            .collect(),
        description: raw.description,
    })
}

/// Read environment-configured agent nodes. A malformed configuration is
/// reported to the API rather than silently disabling all remote agents.
fn load_env_nodes() -> Result<Vec<AgentNode>, String> {
    if let Ok(raw) = std::env::var("GH_AGENT_NODES") {
        if !raw.trim().is_empty() {
            let parsed: Vec<RawAgentNode> = serde_json::from_str(&raw)
                .map_err(|error| format!("GH_AGENT_NODES is not valid JSON: {error}"))?;
            let mut nodes = Vec::new();
            for entry in parsed {
                nodes.push(parse_node(entry)?);
            }
            let mut seen = std::collections::HashSet::new();
            for node in &nodes {
                if !seen.insert(node.id.clone()) {
                    return Err(format!("GH_AGENT_NODES has duplicate node id {}", node.id));
                }
            }
            return Ok(nodes);
        }
    }
    if let Ok(url) = std::env::var("GH_SDG_GATEWAY_URL") {
        let url = url.trim();
        if !url.is_empty() {
            let id = std::env::var("GH_SDG_GATEWAY_ID")
                .ok()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| "sdg-239".into());
            let name = std::env::var("GH_SDG_GATEWAY_NAME")
                .ok()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| "Geo-SDG 239".into());
            let raw = RawAgentNode {
                id,
                url: url.to_string(),
                name: Some(name),
                kind: Some("sdg_gateway".into()),
                capabilities: Vec::new(),
                chat_path: None,
                health_path: None,
                api_key_env: Some("GH_SDG_GATEWAY_KEY".into()),
                api_key: None,
                header: None,
                bearer_token_env: None,
                bearer_token_file: None,
                upstream_agent: None,
                timeout_ms: None,
                max_concurrency: None,
                enabled: Some(true),
                region: std::env::var("GH_SDG_GATEWAY_REGION").ok(),
                tags: vec!["sdg".into()],
                description: Some("Geo-SDG 239 API-key gateway".into()),
            };
            return Ok(vec![parse_node(raw)?]);
        }
    }
    Ok(Vec::new())
}

static SLOT_CONFIG_LOCK: Mutex<()> = Mutex::new(());

fn agent_slots_path(store: &Shared) -> PathBuf {
    store.path.with_file_name(AGENT_SLOTS_FILE)
}

fn read_slot_configs_unlocked(store: &Shared) -> BTreeMap<String, SlotConfig> {
    std::fs::read_to_string(agent_slots_path(store))
        .ok()
        .and_then(|text| serde_json::from_str::<BTreeMap<String, SlotConfig>>(&text).ok())
        .unwrap_or_default()
}

fn read_slot_configs(store: &Shared) -> BTreeMap<String, SlotConfig> {
    let _guard = SLOT_CONFIG_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    read_slot_configs_unlocked(store)
}

fn read_slot_config(store: &Shared, slot: AgentSlot) -> Option<SlotConfig> {
    read_slot_configs(store).remove(slot.key())
}

fn write_slot_configs_unlocked(
    store: &Shared,
    configs: &BTreeMap<String, SlotConfig>,
) -> Result<(), String> {
    let path = agent_slots_path(store);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("agent config directory: {e}"))?;
    }
    let tmp = path.with_extension("json.tmp");
    let text = serde_json::to_string_pretty(configs).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, text).map_err(|e| format!("agent config: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, &path).map_err(|e| format!("agent config: {e}"))
}

fn set_slot_config(store: &Shared, slot: AgentSlot, config: &SlotConfig) -> Result<(), String> {
    let _guard = SLOT_CONFIG_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut configs = read_slot_configs_unlocked(store);
    configs.insert(slot.key().to_string(), config.clone());
    write_slot_configs_unlocked(store, &configs)
}

fn remove_slot_config(store: &Shared, slot: AgentSlot) -> Result<bool, String> {
    let _guard = SLOT_CONFIG_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut configs = read_slot_configs_unlocked(store);
    if configs.remove(slot.key()).is_none() {
        return Ok(false);
    }
    write_slot_configs_unlocked(store, &configs)?;
    Ok(true)
}

fn secrets_dir() -> PathBuf {
    std::env::var("GH_SECRETS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            let home = std::env::var("HOME").unwrap_or_default();
            PathBuf::from(format!("{home}/.config/geoharness"))
        })
}

fn agent_credentials_path() -> PathBuf {
    secrets_dir().join(AGENT_CREDENTIALS_FILE)
}

fn read_agent_credentials() -> BTreeMap<String, AgentSecret> {
    std::fs::read_to_string(agent_credentials_path())
        .ok()
        .and_then(|text| serde_json::from_str::<BTreeMap<String, AgentSecret>>(&text).ok())
        .unwrap_or_default()
}

static CREDENTIALS_LOCK: Mutex<()> = Mutex::new(());

fn write_agent_credentials_unlocked(map: &BTreeMap<String, AgentSecret>) -> Result<(), String> {
    let path = agent_credentials_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("agent credential directory: {e}"))?;
    }
    let tmp = path.with_extension("json.tmp");
    let text = serde_json::to_string_pretty(map).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, text).map_err(|e| format!("agent credentials: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, &path).map_err(|e| format!("agent credentials: {e}"))
}

fn replace_slot_secret(id: &str, secret: AgentSecret) -> Result<(), String> {
    let _guard = CREDENTIALS_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut map = read_agent_credentials();
    map.insert(id.to_string(), secret);
    write_agent_credentials_unlocked(&map)
}

fn remove_slot_secret(id: &str) -> Result<(), String> {
    let _guard = CREDENTIALS_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut map = read_agent_credentials();
    if map.remove(id).is_none() {
        return Ok(());
    }
    write_agent_credentials_unlocked(&map)
}

fn load_slot_secrets(id: &str) -> AgentSecret {
    let _guard = CREDENTIALS_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    read_agent_credentials().remove(id).unwrap_or_default()
}

fn build_slot_node(
    slot: AgentSlot,
    config: &SlotConfig,
    secret: &AgentSecret,
) -> Result<AgentNode, String> {
    let url = config
        .url
        .as_deref()
        .map(str::trim)
        .filter(|url| !url.is_empty())
        .ok_or_else(|| format!("{} integration has no URL", slot.name()))?;
    let upstream_agent = match slot {
        AgentSlot::Satellite => Some(
            config
                .agent_id
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .unwrap_or("satellite")
                .to_string(),
        ),
        AgentSlot::Sdg => None,
    };
    let raw = RawAgentNode {
        id: slot.id().to_string(),
        url: url.to_string(),
        name: Some(slot.name().to_string()),
        kind: Some(slot.kind().to_string()),
        capabilities: Vec::new(),
        chat_path: None,
        health_path: None,
        api_key_env: None,
        api_key: secret.api_key.clone(),
        header: None,
        bearer_token_env: None,
        bearer_token_file: None,
        upstream_agent,
        timeout_ms: Some(match slot {
            AgentSlot::Sdg => DEFAULT_NODE_TIMEOUT_MS,
            AgentSlot::Satellite => 180_000,
        }),
        max_concurrency: Some(match slot {
            AgentSlot::Sdg => 4,
            AgentSlot::Satellite => 2,
        }),
        enabled: Some(true),
        region: None,
        tags: vec![slot.key().to_string()],
        description: Some(match slot {
            AgentSlot::Sdg => "Geo-SDG 239 direct integration".into(),
            AgentSlot::Satellite => "Earth-satellite observation agent (240)".into(),
        }),
    };
    let mut node = parse_node(raw)?;
    node.bearer_token = secret.bearer_token.clone();
    Ok(node)
}

fn persisted_slot_nodes(store: &Shared) -> Result<Vec<AgentNode>, String> {
    let configs = read_slot_configs(store);
    let mut nodes = Vec::new();
    for slot in [AgentSlot::Sdg, AgentSlot::Satellite] {
        let Some(config) = configs.get(slot.key()) else {
            continue;
        };
        if config
            .url
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .is_empty()
        {
            continue;
        }
        let secret = load_slot_secrets(slot.id());
        nodes.push(build_slot_node(slot, config, &secret)?);
    }
    Ok(nodes)
}

/// Read environment and settings-page agent nodes. Persisted settings nodes
/// replace environment entries with the same id, so an admin can test or change
/// an endpoint from the UI without editing process environment.
pub(crate) fn load_nodes(store: &Shared) -> Result<Vec<AgentNode>, String> {
    let mut nodes = load_env_nodes()?;
    for node in persisted_slot_nodes(store)? {
        nodes.retain(|existing| existing.id != node.id);
        nodes.push(node);
    }
    Ok(nodes)
}

fn env_ms(name: &str, default: u64) -> Duration {
    std::env::var(name)
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .map(Duration::from_millis)
        .unwrap_or(Duration::from_millis(default))
}

pub(crate) fn chat_deadline() -> Duration {
    env_ms("GH_AGENT_CHAT_DEADLINE_MS", DEFAULT_CHAT_DEADLINE_MS)
}

pub(crate) fn step_deadline() -> Duration {
    env_ms("GH_AGENT_STEP_DEADLINE_MS", DEFAULT_STEP_DEADLINE_MS)
}

pub(crate) fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .build()
            .expect("reqwest client with native-tls builds")
    })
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

fn integration_keys() -> Vec<String> {
    let mut keys = Vec::new();
    for name in ["GH_AGENT_INTEGRATION_KEY", "GH_AGENT_INTEGRATION_KEYS"] {
        if let Ok(value) = std::env::var(name) {
            for key in value
                .split(',')
                .map(str::trim)
                .filter(|key| !key.is_empty())
            {
                keys.push(key.to_string());
            }
        }
    }
    keys
}

fn cookie_of(headers: &HeaderMap) -> Option<String> {
    headers
        .get(header::COOKIE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string)
}

fn service_identity(body: Option<&Value>) -> (String, Option<String>) {
    let user = body.and_then(|value| value.get("user"));
    let actor = user
        .and_then(|value| value.get("id").or_else(|| value.get("user_id")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.chars().take(128).collect())
        .unwrap_or_else(|| "default".into());
    let name = user
        .and_then(|value| value.get("display_name").or_else(|| value.get("name")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.chars().take(256).collect());
    (actor, name)
}

/// Authenticate either a normal GeoHarness browser session or a server-side
/// integration using `X-GH-Integration-Key`. The service key is deliberately
/// different from the 239 gateway key: rotating one does not rotate the other.
pub(crate) fn resolve_principal(
    store: &Shared,
    headers: &HeaderMap,
    body: Option<&Value>,
) -> Result<Principal, Response> {
    if let Some(user) = auth::current_user(store, cookie_of(headers).as_deref()) {
        return Ok(Principal {
            owner: format!("user:{}", user.id),
            actor: user.id.clone(),
            name: Some(user.name.clone()),
            is_service: false,
            is_admin: user.role == Role::Admin,
        });
    }
    let presented = headers
        .get(INTEGRATION_HEADER)
        .and_then(|value| value.to_str().ok())
        .map(str::trim);
    if let Some(presented) = presented {
        let keys = integration_keys();
        if !keys.is_empty() && keys.iter().any(|key| constant_time_eq(presented, key)) {
            let (actor, name) = service_identity(body);
            return Ok(Principal {
                owner: "svc".into(),
                actor,
                name,
                is_service: true,
                is_admin: false,
            });
        }
    }
    Err(agent_error(
        StatusCode::UNAUTHORIZED,
        "UNAUTHORIZED",
        "sign in or provide a valid X-GH-Integration-Key",
    ))
}

pub(crate) fn agent_error(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    let mut response = (
        status,
        Json(json!({
            "ok": false,
            "error": { "code": code, "message": message.into() },
        })),
    )
        .into_response();
    response
        .headers_mut()
        .insert("Cache-Control", HeaderValue::from_static("no-store"));
    response
}

pub(crate) fn json_response(status: StatusCode, body: Value) -> Response {
    let mut response = (status, Json(body)).into_response();
    response
        .headers_mut()
        .insert("Cache-Control", HeaderValue::from_static("no-store"));
    response
}

fn string_field(value: &Value, names: &[&str]) -> Option<String> {
    names
        .iter()
        .find_map(|name| value.get(*name).and_then(Value::as_str))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

pub(crate) fn request_id(value: &Value) -> String {
    string_field(value, &["request_id", "requestId"])
        .filter(|value| value.chars().count() <= 128)
        .unwrap_or_else(|| gh_core::new_id("req"))
}

pub(crate) fn request_session(value: &Value) -> Option<String> {
    string_field(value, &["session_id", "sessionId"]).map(|value| value.chars().take(256).collect())
}

pub(crate) fn strip_session_namespace(body: &mut Value, namespace: &str) {
    if let Some(session) = body.get("session_id").and_then(Value::as_str) {
        if let Some(rest) = session.strip_prefix(namespace) {
            body["session_id"] = json!(rest);
        }
    }
}

pub(crate) fn select_candidates(
    nodes: &[AgentNode],
    agent: Option<&str>,
    capability: Option<&str>,
    region: Option<&str>,
) -> Result<(Vec<AgentNode>, bool), String> {
    let capability = capability.map(|value| value.trim().to_ascii_lowercase());
    let region = region.map(str::trim).filter(|value| !value.is_empty());
    if let Some(agent) = agent.map(str::trim).filter(|value| !value.is_empty()) {
        let node = nodes
            .iter()
            .find(|node| node.id == agent)
            .ok_or_else(|| format!("unknown agent node {agent}"))?;
        if !node.enabled {
            return Err(format!("agent node {agent} is disabled"));
        }
        if let Some(capability) = &capability {
            if !node.capabilities.iter().any(|item| item == capability) {
                return Err(format!(
                    "agent node {agent} does not advertise capability {capability}"
                ));
            }
        }
        if let Some(region) = region {
            if node.region.as_deref() != Some(region) {
                return Err(format!("agent node {agent} is not in region {region}"));
            }
        }
        return Ok((vec![node.clone()], true));
    }

    let mut candidates: Vec<AgentNode> = nodes
        .iter()
        .filter(|node| node.enabled)
        .filter(|node| {
            capability
                .as_ref()
                .map(|capability| node.capabilities.iter().any(|item| item == capability))
                .unwrap_or(true)
        })
        .filter(|node| {
            region
                .map(|region| node.region.as_deref() == Some(region))
                .unwrap_or(true)
        })
        .cloned()
        .collect();
    if candidates.is_empty() {
        return Err(match (capability, region) {
            (Some(capability), Some(region)) => {
                format!("no enabled agent node offers {capability} in region {region}")
            }
            (Some(capability), None) => format!("no enabled agent node offers {capability}"),
            (None, Some(region)) => format!("no enabled agent node in region {region}"),
            (None, None) => "no agent node is configured".into(),
        });
    }

    // Healthy nodes first, then unknown, then known-bad. Rotate inside each
    // group so equal nodes share traffic. The full order is retained because a
    // failure can then fail over to the next candidate.
    let mut healthy = Vec::new();
    let mut unknown = Vec::new();
    let mut unhealthy = Vec::new();
    for node in &candidates {
        match health_snapshot(&node.id).map(|health| health.ok) {
            Some(true) => healthy.push(node.clone()),
            Some(false) => unhealthy.push(node.clone()),
            None => unknown.push(node.clone()),
        }
    }
    let cursor = NODE_CURSOR.fetch_add(1, Ordering::Relaxed);
    for group in [&mut healthy, &mut unknown, &mut unhealthy] {
        if !group.is_empty() {
            let offset = cursor % group.len();
            group.rotate_left(offset);
        }
    }
    candidates = healthy;
    candidates.extend(unknown);
    candidates.extend(unhealthy);
    Ok((candidates, false))
}

/// Per-call outcome. A transport or protocol failure is represented as a
/// synthetic unified error body so callers never have to branch on reqwest's
/// error type.
#[derive(Clone, Debug)]
pub(crate) struct CallOutcome {
    pub status: StatusCode,
    pub body: Value,
    pub node_id: Option<String>,
    pub node_name: Option<String>,
    pub retryable: bool,
    pub cancelled: bool,
}

impl CallOutcome {
    pub fn ok(&self) -> bool {
        self.status.is_success() && self.body.get("ok").and_then(Value::as_bool).unwrap_or(true)
    }
}

fn failure_outcome(
    status: StatusCode,
    code: &str,
    message: impl Into<String>,
    retryable: bool,
) -> CallOutcome {
    CallOutcome {
        status,
        body: json!({
            "ok": false,
            "error": { "code": code, "message": message.into() },
        }),
        node_id: None,
        node_name: None,
        retryable,
        cancelled: false,
    }
}

fn cancelled_outcome() -> CallOutcome {
    let mut outcome = failure_outcome(
        StatusCode::REQUEST_TIMEOUT,
        "CANCELLED",
        "the agent call was cancelled",
        false,
    );
    outcome.cancelled = true;
    outcome
}

pub(crate) async fn wait_for_cancel(receiver: &mut tokio::sync::watch::Receiver<bool>) {
    loop {
        if *receiver.borrow() {
            return;
        }
        if receiver.changed().await.is_err() {
            // The sender was dropped without cancellation; this call no longer
            // has anyone who can cancel it. Never wake up on that alone.
            std::future::pending::<()>().await;
        }
    }
}

/// Map GeoHarness session keys to 240 conversations. The 240 service keeps
/// multi-turn state under its own opaque conversation ids; GeoHarness callers
/// keep using their ordinary (already user-namespaced) session ids. The map is
/// deliberately process-local: a restart starts a new 240 conversation, which
/// is safer than persisting an externally-owned identifier in the state file.
static SATELLITE_CONVERSATIONS: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();

fn satellite_conversations() -> &'static Mutex<HashMap<String, String>> {
    SATELLITE_CONVERSATIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn satellite_conversation_key(node_id: &str, session_id: &str) -> String {
    format!("{node_id}\u{0}{session_id}")
}

fn satellite_conversation_for(node_id: &str, session_id: &str) -> Option<String> {
    satellite_conversations().lock().ok().and_then(|map| {
        map.get(&satellite_conversation_key(node_id, session_id))
            .cloned()
    })
}

fn remember_satellite_conversation(node_id: &str, session_id: &str, conversation: &str) {
    if let Ok(mut map) = satellite_conversations().lock() {
        if map.len() >= 8192 {
            map.clear();
        }
        map.insert(
            satellite_conversation_key(node_id, session_id),
            conversation.to_string(),
        );
    }
}

fn satellite_requested_conversation(body: &Value) -> Option<String> {
    body.get("conversation_id")
        .or_else(|| body.get("conversationId"))
        .or_else(|| {
            body.get("context")
                .and_then(Value::as_object)
                .and_then(|context| {
                    context
                        .get("conversationId")
                        .or_else(|| context.get("conversation_id"))
                })
        })
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn satellite_locale(value: &str) -> Option<&'static str> {
    match value.trim().to_ascii_lowercase().as_str() {
        "zh" | "zh-cn" | "zh_cn" => Some("zh-CN"),
        "en" | "en-us" | "en_us" => Some("en"),
        "es" => Some("es"),
        _ => None,
    }
}

fn satellite_request_id(value: &str) -> Option<&str> {
    if value.is_empty()
        || value.len() > 128
        || !value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'))
    {
        return None;
    }
    Some(value)
}

/// Translate the generic agent request into the 240 external API's narrow,
/// `additionalProperties: false` contract. Free-form upstream fields belong
/// under `context`; our routing fields (`options`, `agent`, ...) must not leak.
fn satellite_request(
    node: &AgentNode,
    body: &Value,
    conversation: Option<&str>,
) -> Result<Value, String> {
    let content = body
        .get("message")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "message is required".to_string())?;
    let context = body.get("context").and_then(Value::as_object).cloned();
    let pick = |keys: &[&str]| -> Option<String> {
        context.as_ref().and_then(|context| {
            keys.iter()
                .find_map(|key| context.get(*key))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
        })
    };
    let options = body.get("options").and_then(Value::as_object);
    let option = |keys: &[&str]| -> Option<String> {
        options.and_then(|options| {
            keys.iter()
                .find_map(|key| options.get(*key))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
        })
    };
    let mut request = Map::new();
    request.insert("content".into(), Value::String(content.to_string()));
    if let Some(conversation) = conversation.filter(|value| !value.is_empty()) {
        request.insert(
            "conversationId".into(),
            Value::String(conversation.to_string()),
        );
    } else if let Some(agent_id) =
        pick(&["agentId", "agent_id"]).or_else(|| node.upstream_agent.clone())
    {
        request.insert("agentId".into(), Value::String(agent_id));
    }
    if let Some(request_id) = body
        .get("request_id")
        .and_then(Value::as_str)
        .and_then(satellite_request_id)
    {
        request.insert("requestId".into(), Value::String(request_id.to_string()));
    }
    if let Some(model) = pick(&["modelName", "model"]).or_else(|| option(&["modelName", "model"])) {
        request.insert("modelName".into(), Value::String(model));
    }
    if let Some(locale) = pick(&["locale"])
        .or_else(|| body.get("lang").and_then(Value::as_str).map(str::to_string))
        .and_then(|value| satellite_locale(&value))
    {
        request.insert("locale".into(), Value::String(locale.to_string()));
    }
    let aoi = context
        .as_ref()
        .and_then(|value| value.get("aoi"))
        .or_else(|| body.get("aoi"))
        .filter(|value| value.is_object())
        .cloned();
    if let Some(aoi) = aoi {
        request.insert("aoi".into(), aoi);
    }
    let bbox = context
        .as_ref()
        .and_then(|value| value.get("bbox"))
        .or_else(|| body.get("bbox"))
        .filter(|value| value.is_array())
        .cloned();
    if let Some(bbox) = bbox {
        request.insert("bbox".into(), bbox);
    }
    if let Some(mut extra) = context {
        for key in [
            "agentId",
            "agent_id",
            "modelName",
            "model",
            "locale",
            "aoi",
            "bbox",
            "conversationId",
            "conversation_id",
        ] {
            extra.remove(key);
        }
        if !extra.is_empty() {
            request.insert("context".into(), Value::Object(extra));
        }
    }
    Ok(Value::Object(request))
}

fn satellite_error_from_detail(detail: &Value) -> (String, String) {
    if let Some(object) = detail.as_object() {
        let code = object
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or("UPSTREAM_UNAVAILABLE")
            .to_string();
        let message = object
            .get("message")
            .and_then(Value::as_str)
            .or_else(|| object.get("msg").and_then(Value::as_str))
            .unwrap_or("the satellite agent refused the request")
            .to_string();
        return (code, message);
    }
    if let Some(items) = detail.as_array() {
        let message = items
            .iter()
            .map(|item| {
                item.get("msg")
                    .or_else(|| item.get("message"))
                    .and_then(Value::as_str)
                    .unwrap_or("invalid request")
                    .to_string()
            })
            .collect::<Vec<_>>()
            .join("; ");
        return ("UPSTREAM_INVALID_REQUEST".into(), message);
    }
    (
        "UPSTREAM_UNAVAILABLE".into(),
        "the satellite agent returned an error".into(),
    )
}

fn satellite_response(
    node: &AgentNode,
    upstream: Value,
    input_session: Option<&str>,
    request_id: Option<&str>,
    requested_conversation: Option<&str>,
) -> Value {
    if let Some(detail) = upstream.get("detail") {
        let (code, message) = satellite_error_from_detail(detail);
        if let (Some(session), Some(conversation)) = (
            input_session,
            upstream.get("conversationId").and_then(Value::as_str),
        ) {
            remember_satellite_conversation(&node.id, session, conversation);
        }
        return json!({
            "ok": false,
            "error": { "code": code, "message": message },
        });
    }

    let conversation = upstream
        .get("conversationId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    if let (Some(session), Some(conversation)) = (input_session, conversation.as_deref()) {
        remember_satellite_conversation(&node.id, session, conversation);
    }
    if conversation.is_none() {
        if let (Some(session), Some(conversation)) = (input_session, requested_conversation) {
            remember_satellite_conversation(&node.id, session, conversation);
        }
    }

    let status = upstream.get("status").and_then(Value::as_str).unwrap_or(
        if upstream.get("answer").is_some() {
            "success"
        } else {
            "error"
        },
    );
    let interrupted = upstream
        .get("interrupted")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let ok = matches!(status, "success" | "interrupted");
    let answer = upstream
        .get("answer")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let recommendation = upstream
        .get("recommendation")
        .cloned()
        .unwrap_or(Value::Null);
    let passes = upstream.get("passes").cloned().unwrap_or_else(|| json!([]));
    let tool_calls = upstream
        .get("toolCalls")
        .cloned()
        .unwrap_or_else(|| json!([]));

    let mut cards = Vec::new();
    if !recommendation.is_null() {
        cards.push(json!({
            "type": "satellite_recommendation",
            "title": "Satellite image recommendations",
            "data": recommendation,
        }));
    }
    if passes
        .as_array()
        .map(|items| !items.is_empty())
        .unwrap_or(false)
    {
        cards.push(json!({
            "type": "satellite_passes",
            "title": "Satellite pass analyses",
            "items": passes,
        }));
    }

    let mut result = json!({
        "ok": ok,
        "answer": answer,
        "answer_format": "markdown",
        "intent": "satellite",
        "route": "satellite",
        "status": status,
        "runtime": upstream.get("runtime").cloned().unwrap_or(Value::Null),
        "request_id": upstream
            .get("requestId")
            .and_then(Value::as_str)
            .or(request_id)
            .map(str::to_string),
        "session_id": input_session.map(str::to_string),
        "conversation_id": conversation,
        "conversationId": conversation,
        "interrupted": interrupted,
        "humanInput": upstream.get("humanInput").cloned().unwrap_or(Value::Null),
        "recommendation": upstream.get("recommendation").cloned().unwrap_or(Value::Null),
        "passes": passes,
        "toolCalls": tool_calls,
        "trace": tool_calls,
        "cards": cards,
        "actions": [],
        "references": [],
    });
    if !ok {
        let (code, message) = if status == "timeout" {
            (
                "AGENT_TIMEOUT",
                if answer.is_empty() {
                    "the satellite agent timed out".to_string()
                } else {
                    answer.clone()
                },
            )
        } else {
            (
                "UPSTREAM_UNAVAILABLE",
                if answer.is_empty() {
                    format!("the satellite agent returned status {status}")
                } else {
                    answer.clone()
                },
            )
        };
        if let Some(object) = result.as_object_mut() {
            object.insert("error".into(), json!({ "code": code, "message": message }));
        }
    }
    result
}

async fn call_sdg_direct_node(
    node: &AgentNode,
    body: &Value,
    timeout: Duration,
    mut cancel: Option<tokio::sync::watch::Receiver<bool>>,
) -> CallOutcome {
    let started = Instant::now();
    let (Some(api_key), Some(bearer_token)) = (node.api_key(), node.bearer_token()) else {
        return failure_outcome(
            StatusCode::SERVICE_UNAVAILABLE,
            "UPSTREAM_UNAVAILABLE",
            format!(
                "agent node {} needs both a 239 Agent API key and an SSO bearer token; configure them in Settings → Network",
                node.id
            ),
            false,
        )
        .with_node(node);
    };
    let cfg = match gh_sdg_gateway::GatewayConfig::direct(
        &node.base_url,
        &api_key,
        &bearer_token,
        timeout,
    ) {
        Ok(cfg) => cfg,
        Err(error) => {
            return failure_outcome(
                StatusCode::SERVICE_UNAVAILABLE,
                "UPSTREAM_UNAVAILABLE",
                format!(
                    "agent node {} could not use the 239 direct integration: {error}",
                    node.id
                ),
                false,
            )
            .with_node(node);
        }
    };
    let call = cfg.direct_chat(body);
    let (status, body) = if let Some(receiver) = cancel.as_mut() {
        tokio::select! {
            _ = wait_for_cancel(receiver) => return cancelled_outcome(),
            result = call => result,
        }
    } else {
        call.await
    };
    let latency = started.elapsed().as_millis() as u64;
    let body_ok = body.get("ok").and_then(Value::as_bool);
    let ok = status.is_success() && body_ok.unwrap_or(false);
    let detail = body
        .get("error")
        .and_then(|error| error.get("message"))
        .and_then(Value::as_str)
        .map(|message| message.chars().take(240).collect::<String>());
    if ok {
        update_health(&node.id, true, latency, None);
    } else if status.is_server_error() || status == StatusCode::REQUEST_TIMEOUT {
        update_health(
            &node.id,
            false,
            latency,
            Some(detail.unwrap_or_else(|| format!("HTTP {}", status.as_u16()))),
        );
    }
    let retryable = !status.is_success()
        && matches!(
            status,
            StatusCode::REQUEST_TIMEOUT
                | StatusCode::TOO_MANY_REQUESTS
                | StatusCode::INTERNAL_SERVER_ERROR
                | StatusCode::BAD_GATEWAY
                | StatusCode::SERVICE_UNAVAILABLE
                | StatusCode::GATEWAY_TIMEOUT
        );
    CallOutcome {
        status,
        body,
        node_id: Some(node.id.clone()),
        node_name: Some(node.name.clone()),
        retryable,
        cancelled: false,
    }
}

async fn call_node(
    node: &AgentNode,
    body: &Value,
    timeout: Duration,
    mut cancel: Option<tokio::sync::watch::Receiver<bool>>,
) -> CallOutcome {
    let started = Instant::now();
    let satellite = node.is_satellite();
    if node.is_sdg_direct() {
        return call_sdg_direct_node(node, body, timeout, cancel).await;
    }
    let input_session = body
        .get("session_id")
        .or_else(|| body.get("sessionId"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let input_request_id = body
        .get("request_id")
        .and_then(Value::as_str)
        .map(str::to_string);
    let satellite_conversation = if satellite {
        satellite_requested_conversation(body).or_else(|| {
            input_session
                .as_deref()
                .and_then(|session| satellite_conversation_for(&node.id, session))
        })
    } else {
        None
    };
    let api_key = node.api_key();
    let bearer = if satellite { node.bearer_token() } else { None };
    if satellite && api_key.is_none() {
        return failure_outcome(
            StatusCode::SERVICE_UNAVAILABLE,
            "UPSTREAM_UNAVAILABLE",
            format!(
                "agent node {} has no external app key; set apiKeyEnv or apiKey",
                node.id
            ),
            false,
        )
        .with_node(node);
    }
    if satellite && bearer.is_none() {
        return failure_outcome(
            StatusCode::SERVICE_UNAVAILABLE,
            "UPSTREAM_UNAVAILABLE",
            format!(
                "agent node {} has no SSO bearer token; set bearerTokenEnv or bearerTokenFile",
                node.id
            ),
            false,
        )
        .with_node(node);
    }
    let upstream_body = if satellite {
        match satellite_request(node, body, satellite_conversation.as_deref()) {
            Ok(body) => body,
            Err(message) => {
                return failure_outcome(StatusCode::BAD_REQUEST, "INVALID_REQUEST", message, false)
                    .with_node(node)
            }
        }
    } else {
        body.clone()
    };
    let mut request = client()
        .post(node.chat_url())
        .header("Accept", "application/json")
        .header("Content-Type", "application/json")
        .timeout(timeout)
        .body(upstream_body.to_string());
    if let Some(key) = api_key {
        request = request.header(&node.header, key);
    }
    if let Some(token) = bearer {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let send = request.send();
    let response = if let Some(receiver) = cancel.as_mut() {
        tokio::select! {
            _ = wait_for_cancel(receiver) => return cancelled_outcome(),
            result = send => result,
        }
    } else {
        send.await
    };
    let response = match response {
        Ok(response) => response,
        Err(error) => {
            let timeout = error.is_timeout();
            let message = if timeout {
                format!("agent node {} timed out", node.id)
            } else {
                format!("agent node {} could not be reached: {error}", node.id)
            };
            update_health(
                &node.id,
                false,
                started.elapsed().as_millis() as u64,
                Some(message.clone()),
            );
            return failure_outcome(
                if timeout {
                    StatusCode::GATEWAY_TIMEOUT
                } else {
                    StatusCode::BAD_GATEWAY
                },
                if timeout {
                    "AGENT_TIMEOUT"
                } else {
                    "UPSTREAM_UNAVAILABLE"
                },
                message,
                true,
            )
            .with_node(node);
        }
    };
    let latency = started.elapsed().as_millis() as u64;
    let mut status = response.status();
    if let Some(length) = response.content_length() {
        if length > MAX_RESPONSE_BYTES as u64 {
            let message = format!(
                "agent node {} response exceeds {} bytes",
                node.id, MAX_RESPONSE_BYTES
            );
            update_health(&node.id, false, latency, Some(message.clone()));
            return failure_outcome(
                StatusCode::BAD_GATEWAY,
                "UPSTREAM_UNAVAILABLE",
                message,
                false,
            )
            .with_node(node);
        }
    }
    let bytes = match response.bytes().await {
        Ok(bytes) => bytes,
        Err(error) => {
            let message = format!("agent node {} response could not be read: {error}", node.id);
            update_health(&node.id, false, latency, Some(message.clone()));
            return failure_outcome(
                StatusCode::BAD_GATEWAY,
                "UPSTREAM_UNAVAILABLE",
                message,
                true,
            )
            .with_node(node);
        }
    };
    if bytes.len() > MAX_RESPONSE_BYTES {
        let message = format!(
            "agent node {} response exceeds {} bytes",
            node.id, MAX_RESPONSE_BYTES
        );
        update_health(&node.id, false, latency, Some(message.clone()));
        return failure_outcome(
            StatusCode::BAD_GATEWAY,
            "UPSTREAM_UNAVAILABLE",
            message,
            false,
        )
        .with_node(node);
    }
    let upstream: Value = match serde_json::from_slice(&bytes) {
        Ok(body) => body,
        Err(error) => {
            let message = format!("agent node {} returned non-JSON: {error}", node.id);
            update_health(&node.id, false, latency, Some(message.clone()));
            return failure_outcome(
                StatusCode::BAD_GATEWAY,
                "UPSTREAM_UNAVAILABLE",
                message,
                false,
            )
            .with_node(node);
        }
    };
    if !upstream.is_object() {
        let message = format!("agent node {} returned a non-object JSON response", node.id);
        update_health(&node.id, false, latency, Some(message.clone()));
        return failure_outcome(
            StatusCode::BAD_GATEWAY,
            "UPSTREAM_UNAVAILABLE",
            message,
            false,
        )
        .with_node(node);
    }
    let body = if satellite {
        let body = satellite_response(
            node,
            upstream,
            input_session.as_deref(),
            input_request_id.as_deref(),
            satellite_conversation.as_deref(),
        );
        if status.is_success() && body.get("ok").and_then(Value::as_bool) == Some(false) {
            status = StatusCode::BAD_GATEWAY;
        }
        body
    } else {
        upstream
    };
    if !body.is_object() {
        let message = format!("agent node {} returned a non-object JSON response", node.id);
        update_health(&node.id, false, latency, Some(message.clone()));
        return failure_outcome(
            StatusCode::BAD_GATEWAY,
            "UPSTREAM_UNAVAILABLE",
            message,
            false,
        )
        .with_node(node);
    }
    let body_ok = body.get("ok").and_then(Value::as_bool);
    let ok = status.is_success() && body_ok.unwrap_or(true);
    if status.is_server_error() || status == StatusCode::REQUEST_TIMEOUT {
        update_health(
            &node.id,
            false,
            latency,
            Some(format!("HTTP {}", status.as_u16())),
        );
    } else if status.is_success() {
        update_health(&node.id, true, latency, None);
    } else if status == StatusCode::TOO_MANY_REQUESTS
        || status == StatusCode::UNAUTHORIZED
        || status == StatusCode::FORBIDDEN
    {
        // The node is reachable; these are configuration/rate conditions, not
        // transport failures. Keep the health probe's view of reachability.
    }
    let retryable = !status.is_success() && {
        matches!(
            status,
            StatusCode::REQUEST_TIMEOUT
                | StatusCode::TOO_MANY_REQUESTS
                | StatusCode::INTERNAL_SERVER_ERROR
                | StatusCode::BAD_GATEWAY
                | StatusCode::SERVICE_UNAVAILABLE
                | StatusCode::GATEWAY_TIMEOUT
        )
    } || (status.is_success() && !ok && {
        body.get("error")
            .and_then(|error| error.get("code"))
            .and_then(Value::as_str)
            .map(|code| {
                matches!(
                    code,
                    "UPSTREAM_UNAVAILABLE" | "AGENT_TIMEOUT" | "RATE_LIMITED"
                )
            })
            .unwrap_or(false)
    });
    CallOutcome {
        status,
        body,
        node_id: Some(node.id.clone()),
        node_name: Some(node.name.clone()),
        retryable,
        cancelled: false,
    }
}

impl CallOutcome {
    fn with_node(mut self, node: &AgentNode) -> Self {
        self.node_id = Some(node.id.clone());
        self.node_name = Some(node.name.clone());
        self
    }
}

/// Invoke a selected node, failing over within the candidates and deadline.
pub(crate) async fn invoke(
    candidates: &[AgentNode],
    body: &Value,
    deadline: Option<Instant>,
    attempts: usize,
    cancel: Option<tokio::sync::watch::Receiver<bool>>,
) -> CallOutcome {
    if candidates.is_empty() {
        return failure_outcome(
            StatusCode::SERVICE_UNAVAILABLE,
            "UPSTREAM_UNAVAILABLE",
            "no agent node is configured",
            false,
        );
    }
    let mut last = None;
    let max_attempts = attempts.max(1).min(candidates.len());
    for (index, node) in candidates.iter().take(max_attempts).enumerate() {
        if let Some(receiver) = cancel.as_ref() {
            if *receiver.borrow() {
                return cancelled_outcome();
            }
        }
        let timeout = if let Some(deadline) = deadline {
            match deadline.checked_duration_since(Instant::now()) {
                Some(left) if left > Duration::from_millis(50) => node.timeout.min(left),
                _ => {
                    return failure_outcome(
                        StatusCode::GATEWAY_TIMEOUT,
                        "AGENT_TIMEOUT",
                        "the agent call ran out of its overall deadline",
                        false,
                    )
                }
            }
        } else {
            node.timeout
        };
        let result = call_node(node, body, timeout, cancel.as_ref().cloned()).await;
        if result.cancelled {
            return result;
        }
        if result.ok() {
            return result;
        }
        let retryable = result.retryable;
        last = Some(result);
        if !retryable || index + 1 >= max_attempts {
            break;
        }
    }
    last.unwrap_or_else(|| {
        failure_outcome(
            StatusCode::BAD_GATEWAY,
            "UPSTREAM_UNAVAILABLE",
            "the agent node did not return an answer",
            false,
        )
    })
}

fn capability_mode(capability: &str) -> Option<&'static str> {
    match capability.trim().to_ascii_lowercase().as_str() {
        "sdg.query" | "sdg.evaluate" | "sdg.indicator" | "query" | "evaluate" => Some("query"),
        "sdg.spatial" | "sdg.mgci" | "spatial" => Some("spatial"),
        "sdg.knowledge" | "sdg.kb" | "knowledge" => Some("knowledge"),
        "sdg.web" | "web" => Some("web"),
        "sdg.chat" | "agent.chat" | "chat" => Some("auto"),
        _ => None,
    }
}

pub(crate) struct PreparedRequest {
    pub body: Value,
}

/// Normalise a caller request into the gateway's one-chat contract, namespace
/// the 239 session, and attach the routing capability's mode. Removing routing
/// fields here means a node cannot accidentally see GeoHarness's node-selection
/// hints as part of the prompt payload.
pub(crate) fn prepare_request(
    raw: &Value,
    session_namespace: &str,
    request_id: String,
    session_fallback: Option<&str>,
    capability: Option<&str>,
    forced_mode: Option<&str>,
) -> Result<PreparedRequest, String> {
    let mut object = raw
        .as_object()
        .cloned()
        .ok_or_else(|| "agent request must be a JSON object".to_string())?;
    let message = object
        .get("message")
        .or_else(|| object.get("question"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "message is required".to_string())?
        .to_string();
    if message.chars().count() > MAX_MESSAGE_CHARS {
        return Err(format!(
            "message is longer than {MAX_MESSAGE_CHARS} characters"
        ));
    }
    object.insert("message".into(), Value::String(message));
    object.remove("question");
    object.remove("agent");
    object.remove("capability");
    object.remove("region");
    let top_level_mode = object
        .get("mode")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|mode| !mode.is_empty())
        .map(str::to_string);
    object.remove("mode");
    object.remove("depends_on");
    object.remove("dependsOn");
    object.remove("final");
    object.remove("id");
    object.remove("title");

    object.insert("request_id".into(), Value::String(request_id.clone()));
    let original_session = object
        .get("session_id")
        .or_else(|| object.get("sessionId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .or_else(|| session_fallback.map(str::to_string));
    object.remove("sessionId");
    if let Some(session) = &original_session {
        object.insert(
            "session_id".into(),
            Value::String(format!(
                "{session_namespace}{}",
                session.chars().take(512).collect::<String>()
            )),
        );
    } else {
        object.remove("session_id");
    }

    let mut options = match object.get("options") {
        None | Some(Value::Null) => Map::new(),
        Some(value) if value.is_object() => value.as_object().cloned().unwrap_or_default(),
        Some(_) => return Err("options must be an object".into()),
    };
    let mode = forced_mode
        .map(str::to_string)
        .or_else(|| capability.and_then(capability_mode).map(str::to_string));
    if let Some(mode) = mode {
        options.insert("mode".into(), Value::String(mode));
    } else if !options.contains_key("mode") {
        if let Some(mode) = top_level_mode {
            options.insert("mode".into(), Value::String(mode));
        }
    }
    if !options.is_empty() {
        object.insert("options".into(), Value::Object(options));
    } else {
        object.remove("options");
    }

    Ok(PreparedRequest {
        body: Value::Object(object),
    })
}

async fn probe_node(node: &AgentNode) -> NodeHealth {
    let started = Instant::now();
    let timeout = env_ms("GH_AGENT_HEALTH_TIMEOUT_MS", DEFAULT_HEALTH_TIMEOUT_MS).min(node.timeout);
    let mut request = client()
        .get(node.health_url())
        .header("Accept", "application/json")
        .timeout(timeout);
    if let Some(key) = node.api_key() {
        request = request.header(&node.header, key);
    }
    if node.is_satellite() || node.is_sdg_direct() {
        if let Some(token) = node.bearer_token() {
            request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
        }
    }
    let result = match request.send().await {
        Ok(response) => {
            let status = response.status();
            let body = response.json::<Value>().await.ok();
            let healthy = status.is_success()
                && body
                    .as_ref()
                    .and_then(|value| value.get("ok"))
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
            NodeHealth {
                ok: healthy,
                latency_ms: started.elapsed().as_millis() as u64,
                checked_at: gh_core::now_iso(),
                error: if healthy {
                    None
                } else {
                    Some(format!("HTTP {}", status.as_u16()))
                },
            }
        }
        Err(error) => NodeHealth {
            ok: false,
            latency_ms: started.elapsed().as_millis() as u64,
            checked_at: gh_core::now_iso(),
            error: Some(if error.is_timeout() {
                "health check timed out".into()
            } else {
                error.to_string()
            }),
        },
    };
    update_health(&node.id, result.ok, result.latency_ms, result.error.clone());
    result
}

fn node_view(node: &AgentNode, health: Option<NodeHealth>) -> Value {
    json!({
        "id": node.id,
        "name": node.name,
        "kind": node.kind,
        "url": node.base_url,
        "chatPath": node.chat_path,
        "description": node.description,
        "capabilities": node.capabilities,
        "enabled": node.enabled,
        "region": node.region,
        "tags": node.tags,
        "timeoutMs": node.timeout.as_millis() as u64,
        "maxConcurrency": node.max_concurrency,
        "keyConfigured": node.api_key().is_some(),
        "bearerConfigured": node.bearer_token().is_some(),
        "upstreamAgent": node.upstream_agent,
        "health": health.map(|health| json!({
            "ok": health.ok,
            "latencyMs": health.latency_ms,
            "checkedAt": health.checked_at,
            "error": health.error,
        })).unwrap_or_else(|| json!({ "ok": null })),
    })
}

fn target_fields(body: &Value) -> Result<(Option<String>, Option<String>, Option<String>), String> {
    let object = body
        .as_object()
        .ok_or_else(|| "request body must be a JSON object".to_string())?;
    let pick = |key: &str| -> Result<Option<String>, String> {
        match object.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(value)) if value.trim().is_empty() => Ok(None),
            Some(Value::String(value)) => Ok(Some(value.trim().to_string())),
            Some(_) => Err(format!("{key} must be a string when provided")),
        }
    };
    Ok((pick("agent")?, pick("capability")?, pick("region")?))
}

async fn chat_call(
    store: Shared,
    headers: HeaderMap,
    body: Result<Json<Value>, JsonRejection>,
    forced_mode: Option<&str>,
) -> Response {
    let started = Instant::now();
    let body = match body {
        Ok(Json(value)) => value,
        Err(rejection) => {
            return agent_error(
                rejection.status(),
                "INVALID_REQUEST",
                "request body is not valid JSON",
            );
        }
    };
    let principal = match resolve_principal(&store, &headers, Some(&body)) {
        Ok(principal) => principal,
        Err(response) => return response,
    };
    let (node_id, capability, region) = match target_fields(&body) {
        Ok(fields) => fields,
        Err(message) => return agent_error(StatusCode::BAD_REQUEST, "INVALID_REQUEST", message),
    };
    let nodes = match load_nodes(&store) {
        Ok(nodes) => nodes,
        Err(error) => {
            return agent_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "UPSTREAM_UNAVAILABLE",
                error,
            )
        }
    };
    if nodes.is_empty() {
        return agent_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "UPSTREAM_UNAVAILABLE",
            "no agent node is configured; add one in Settings → Network or set GH_AGENT_NODES",
        );
    }
    let (candidates, explicit) = match select_candidates(
        &nodes,
        node_id.as_deref(),
        capability.as_deref(),
        region.as_deref(),
    ) {
        Ok(candidates) => candidates,
        Err(error) => {
            let status = if node_id.is_some() {
                StatusCode::BAD_REQUEST
            } else {
                StatusCode::SERVICE_UNAVAILABLE
            };
            let code = if node_id.is_some() {
                "INVALID_REQUEST"
            } else {
                "UPSTREAM_UNAVAILABLE"
            };
            return agent_error(status, code, error);
        }
    };
    let request_id = request_id(&body);
    let prepared = match prepare_request(
        &body,
        &principal.session_namespace(),
        request_id.clone(),
        None,
        capability.as_deref(),
        forced_mode,
    ) {
        Ok(prepared) => prepared,
        Err(message) => return agent_error(StatusCode::BAD_REQUEST, "INVALID_REQUEST", message),
    };
    let attempts = if explicit { 1 } else { DEFAULT_MAX_ATTEMPTS };
    let outcome = invoke(
        &candidates,
        &prepared.body,
        Some(Instant::now() + chat_deadline()),
        attempts,
        None,
    )
    .await;
    let mut body = outcome.body.clone();
    let namespace = principal.session_namespace();
    strip_session_namespace(&mut body, &namespace);
    if body.get("request_id").and_then(Value::as_str).is_none() {
        if let Some(object) = body.as_object_mut() {
            object.insert("request_id".into(), Value::String(request_id.clone()));
        }
    }
    if let Some(object) = body.as_object_mut() {
        if let Some(node_id) = &outcome.node_id {
            object
                .entry("agent".to_string())
                .or_insert_with(|| json!(node_id));
        }
        if let Some(node_name) = &outcome.node_name {
            object
                .entry("agentName".to_string())
                .or_insert_with(|| json!(node_name));
        }
        if object.get("ok").is_none() {
            object.insert("ok".into(), json!(outcome.ok()));
        }
    }
    let mut response_status = outcome.status;
    if outcome.node_id.is_some()
        && matches!(
            response_status,
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
        )
    {
        if let Some(object) = body.as_object_mut() {
            object.insert("ok".into(), json!(false));
            object.insert(
                "error".into(),
                json!({
                    "code": "UPSTREAM_UNAVAILABLE",
                    "message": "the agent node rejected GeoHarness's upstream credential; check its API key or SSO token",
                }),
            );
        }
        response_status = StatusCode::BAD_GATEWAY;
    }
    let elapsed = started.elapsed().as_millis() as u64;
    tracing::info!(
        request_id = %request_id,
        node = outcome.node_id.as_deref().unwrap_or("-"),
        status = %outcome.status,
        elapsed_ms = elapsed,
        "GeoHarness agent call"
    );
    json_response(response_status, body)
}

async fn list_agents(State(store): State<Shared>, headers: HeaderMap) -> Response {
    let principal = match resolve_principal(&store, &headers, None) {
        Ok(principal) => principal,
        Err(response) => return response,
    };
    let _ = principal;
    match load_nodes(&store) {
        Ok(nodes) => {
            let agents: Vec<Value> = nodes
                .iter()
                .map(|node| node_view(node, health_snapshot(&node.id)))
                .collect();
            json_response(
                StatusCode::OK,
                json!({ "ok": true, "agents": agents, "configError": null }),
            )
        }
        Err(error) => json_response(
            StatusCode::OK,
            json!({ "ok": true, "agents": [], "configError": error }),
        ),
    }
}

async fn check_agent(
    State(store): State<Shared>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(response) = resolve_principal(&store, &headers, None) {
        return response;
    }
    let nodes = match load_nodes(&store) {
        Ok(nodes) => nodes,
        Err(error) => {
            return agent_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "UPSTREAM_UNAVAILABLE",
                error,
            )
        }
    };
    let Some(node) = nodes.into_iter().find(|node| node.id == id) else {
        return agent_error(
            StatusCode::NOT_FOUND,
            "NOT_FOUND",
            format!("unknown agent node {id}"),
        );
    };
    let health = probe_node(&node).await;
    json_response(
        StatusCode::OK,
        json!({
            "ok": true,
            "node": node.id,
            "health": {
                "ok": health.ok,
                "latencyMs": health.latency_ms,
                "checkedAt": health.checked_at,
                "error": health.error,
            }
        }),
    )
}

async fn agent_chat(
    State(store): State<Shared>,
    headers: HeaderMap,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    chat_call(store, headers, body, None).await
}

async fn agent_query(
    State(store): State<Shared>,
    headers: HeaderMap,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    chat_call(store, headers, body, Some("query")).await
}

/// Run occasional health probes in the background. The fast path for chat never
/// waits for a probe; the node list exposes the cached result and an operator
/// can force a fresh probe.
pub fn spawn_health_loop(store: Shared) {
    let interval_secs = std::env::var("GH_AGENT_HEALTH_INTERVAL_S")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(30);
    if interval_secs == 0 {
        return;
    }
    tokio::spawn(async move {
        loop {
            match load_nodes(&store) {
                Ok(nodes) => {
                    for node in &nodes {
                        let health = probe_node(node).await;
                        tracing::debug!(
                            node = %node.id,
                            ok = health.ok,
                            latency_ms = health.latency_ms,
                            "agent node health probe"
                        );
                    }
                }
                Err(error) => {
                    tracing::warn!(%error, "agent health probe skipped: invalid agent configuration");
                }
            }
            tokio::time::sleep(Duration::from_secs(interval_secs)).await;
        }
    });
}

fn config_user(store: &Shared, headers: &HeaderMap) -> Result<gh_core::User, ApiError> {
    crate::auth::current_user(store, cookie_of(headers).as_deref())
        .ok_or_else(ApiError::unauthorized)
}

fn config_admin(store: &Shared, headers: &HeaderMap) -> Result<(), ApiError> {
    let user = config_user(store, headers)?;
    if user.role != Role::Admin {
        return Err(ApiError::new(
            403,
            "only an admin changes agent integration configuration",
        ));
    }
    Ok(())
}

fn config_slot(raw: &str) -> Result<AgentSlot, ApiError> {
    AgentSlot::parse(raw).ok_or_else(|| ApiError::not_found("unknown agent integration"))
}

fn validate_config_url(value: &str) -> Result<String, ApiError> {
    let url = value.trim();
    if url.is_empty() {
        return Err(ApiError::bad_request("url is required"));
    }
    if url.len() > 2048 || url.chars().any(char::is_whitespace) {
        return Err(ApiError::bad_request("that is not a valid service URL"));
    }
    let parsed =
        reqwest::Url::parse(url).map_err(|error| ApiError::bad_request(format!("url: {error}")))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(ApiError::bad_request(
            "url must be an http(s) service address",
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(ApiError::bad_request(
            "put credentials in the dedicated credential fields, not inside the URL",
        ));
    }
    Ok(url.to_string())
}

fn requested_credential(
    body: &Value,
    field: &str,
    label: &str,
    current: Option<String>,
    max_len: usize,
) -> Result<Option<String>, ApiError> {
    match body.get(field) {
        None | Some(Value::Null) => Ok(current),
        Some(Value::String(value)) => {
            let value = value.trim();
            if value.is_empty() {
                return Ok(current);
            }
            if value.len() > max_len || value.chars().any(char::is_control) {
                return Err(ApiError::bad_request(format!(
                    "that {label} is invalid or too long"
                )));
            }
            Ok(Some(value.to_string()))
        }
        Some(_) => Err(ApiError::bad_request(format!("{field} must be a string"))),
    }
}

fn requested_timestamp(
    body: &Value,
    field: &str,
    label: &str,
    current: Option<i64>,
) -> Result<Option<i64>, ApiError> {
    match body.get(field) {
        None => Ok(current),
        Some(Value::Null) => Ok(None),
        Some(Value::Number(value)) => value
            .as_i64()
            .filter(|seconds| *seconds > 0)
            .map(Some)
            .ok_or_else(|| {
                ApiError::bad_request(format!("{label} must be a positive Unix timestamp"))
            }),
        Some(_) => Err(ApiError::bad_request(format!(
            "{field} must be a Unix timestamp or null"
        ))),
    }
}

fn requested_metadata(
    body: &Value,
    field: &str,
    label: &str,
    current: Option<String>,
    max_len: usize,
) -> Result<Option<String>, ApiError> {
    match body.get(field) {
        None => Ok(current),
        Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => {
            let value = value.trim();
            if value.is_empty() {
                return Ok(None);
            }
            if value.len() > max_len || value.chars().any(char::is_control) {
                return Err(ApiError::bad_request(format!(
                    "that {label} is invalid or too long"
                )));
            }
            Ok(Some(value.to_string()))
        }
        Some(_) => Err(ApiError::bad_request(format!("{field} must be a string"))),
    }
}

fn requested_agent_id(body: &Value, current: Option<&str>) -> Result<Option<String>, ApiError> {
    let fallback = || {
        current
            .map(str::to_string)
            .or_else(|| Some("satellite".to_string()))
    };
    let value = match body.get("agentId") {
        None | Some(Value::Null) => return Ok(fallback()),
        Some(Value::String(value)) if value.trim().is_empty() => return Ok(fallback()),
        Some(Value::String(value)) => value.trim(),
        Some(_) => return Err(ApiError::bad_request("agentId must be a string")),
    };
    if value.len() > 80 || value.chars().any(char::is_control) {
        return Err(ApiError::bad_request(
            "that agent id is invalid or too long",
        ));
    }
    Ok(Some(value.to_string()))
}

fn slot_health_value(health: &NodeHealth) -> Value {
    json!({
        "ok": health.ok,
        "latencyMs": health.latency_ms,
        "checkedAt": health.checked_at,
        "error": health.error,
    })
}

async fn slot_config_view(store: &Shared, slot: AgentSlot) -> Result<Value, ApiError> {
    let nodes = load_nodes(store).map_err(|error| ApiError::new(500, error))?;
    let node = nodes.into_iter().find(|node| node.id == slot.id());
    let persisted = read_slot_config(store, slot)
        .and_then(|config| config.url)
        .map(|url| !url.trim().is_empty())
        .unwrap_or(false);
    let source = if persisted {
        Some("settings")
    } else if node.is_some() {
        Some("environment")
    } else {
        None
    };
    let health = match &node {
        Some(node) => Some(probe_node(node).await),
        None => None,
    };
    let secret = load_slot_secrets(slot.id());
    Ok(json!({
        "slot": slot.key(),
        "configured": node.is_some(),
        "source": source,
        "id": node.as_ref().map(|node| node.id.clone()).unwrap_or_else(|| slot.id().to_string()),
        "name": node.as_ref().map(|node| node.name.clone()).unwrap_or_else(|| slot.name().to_string()),
        "kind": node.as_ref().map(|node| node.kind.clone()).unwrap_or_else(|| slot.kind().to_string()),
        "url": node.as_ref().map(|node| node.base_url.clone()).unwrap_or_default(),
        "agentId": node.as_ref().and_then(|node| node.upstream_agent.clone()),
        "apiKeyConfigured": node.as_ref().map(|node| node.api_key().is_some()).unwrap_or(false),
        "bearerTokenConfigured": node.as_ref().map(|node| node.bearer_token().is_some()).unwrap_or(false),
        "bearerTokenExpiresAt": secret.bearer_expires_at,
        "bearerUser": secret.bearer_user,
        "health": health.as_ref().map(slot_health_value),
    }))
}

async fn agent_config_get(
    State(store): State<Shared>,
    headers: HeaderMap,
    Path(slot): Path<String>,
) -> Result<Json<Value>, ApiError> {
    config_user(&store, &headers)?;
    let slot = config_slot(&slot)?;
    Ok(Json(slot_config_view(&store, slot).await?))
}

async fn agent_config_put(
    State(store): State<Shared>,
    headers: HeaderMap,
    Path(slot): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    config_admin(&store, &headers)?;
    let slot = config_slot(&slot)?;
    let object = body
        .as_object()
        .ok_or_else(|| ApiError::bad_request("request body must be a JSON object"))?;
    let current_node = load_nodes(&store)
        .map_err(|error| ApiError::new(500, error))?
        .into_iter()
        .find(|node| node.id == slot.id());

    let url = match object.get("url") {
        Some(Value::String(value)) if !value.trim().is_empty() => value.clone(),
        Some(Value::String(_)) | None | Some(Value::Null) => current_node
            .as_ref()
            .map(|node| node.base_url.clone())
            .ok_or_else(|| ApiError::bad_request("url is required"))?,
        Some(_) => return Err(ApiError::bad_request("url must be a string")),
    };
    let url = validate_config_url(&url)?;

    let agent_id = if slot == AgentSlot::Satellite {
        requested_agent_id(
            &body,
            current_node
                .as_ref()
                .and_then(|node| node.upstream_agent.as_deref()),
        )?
    } else {
        None
    };
    let existing_key = current_node.as_ref().and_then(AgentNode::api_key);
    let api_key = requested_credential(&body, "apiKey", "API key", existing_key, 4096)?;
    let supplied_bearer = body
        .get("bearerToken")
        .and_then(Value::as_str)
        .map(str::trim)
        .is_some_and(|value| !value.is_empty());
    let existing_bearer = current_node.as_ref().and_then(AgentNode::bearer_token);
    let bearer_token = requested_credential(
        &body,
        "bearerToken",
        "SSO bearer token",
        existing_bearer,
        16_384,
    )?;
    let current_secret = load_slot_secrets(slot.id());
    let expiry_fallback = if supplied_bearer {
        None
    } else {
        current_secret.bearer_expires_at
    };
    let bearer_expires_at = requested_timestamp(
        &body,
        "bearerTokenExpiresAt",
        "SSO token expiry",
        expiry_fallback,
    )?;
    let user_fallback = if supplied_bearer {
        None
    } else {
        current_secret.bearer_user.clone()
    };
    let bearer_user = requested_metadata(&body, "bearerUser", "SSO user", user_fallback, 256)?;
    if api_key.is_none() {
        return Err(ApiError::bad_request("an API key is required"));
    }
    if bearer_token.is_none() {
        return Err(ApiError::bad_request(match slot {
            AgentSlot::Sdg => "an SSO bearer token is required for the Geo-SDG integration",
            AgentSlot::Satellite => "an SSO bearer token is required for the satellite integration",
        }));
    }

    replace_slot_secret(
        slot.id(),
        AgentSecret {
            api_key,
            bearer_token,
            bearer_expires_at,
            bearer_user,
        },
    )
    .map_err(|error| ApiError::new(500, format!("could not save agent credentials: {error}")))?;
    set_slot_config(
        &store,
        slot,
        &SlotConfig {
            url: Some(url),
            agent_id,
        },
    )
    .map_err(|error| ApiError::new(500, format!("could not save agent configuration: {error}")))?;
    clear_health(slot.id());
    Ok(Json(slot_config_view(&store, slot).await?))
}

async fn agent_config_delete(
    State(store): State<Shared>,
    headers: HeaderMap,
    Path(slot): Path<String>,
) -> Result<Json<Value>, ApiError> {
    config_admin(&store, &headers)?;
    let slot = config_slot(&slot)?;
    if remove_slot_config(&store, slot).map_err(|error| {
        ApiError::new(
            500,
            format!("could not remove agent configuration: {error}"),
        )
    })? {
        clear_health(slot.id());
    }
    remove_slot_secret(slot.id()).map_err(|error| {
        ApiError::new(500, format!("could not remove agent credentials: {error}"))
    })?;
    Ok(Json(slot_config_view(&store, slot).await?))
}

pub(crate) fn router() -> Router<Shared> {
    Router::new()
        .route("/api/agents", get(list_agents))
        .route("/api/agents/{id}/check", post(check_agent))
        .route("/api/agent/chat", post(agent_chat))
        .route("/api/agent/query", post(agent_query))
        .route(
            "/api/agent/config/{slot}",
            get(agent_config_get)
                .put(agent_config_put)
                .delete(agent_config_delete),
        )
}
