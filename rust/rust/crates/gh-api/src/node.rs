//! Talking to a GeoNode: the GeoMCP client, and the node registry.
//!
//! The node is a real peer, not a stub: `http://100.83.183.86:9861` answers
//! `geo.health`, `geo.capabilities` and `geo.execute` over JSON-RPC at `/geomcp`.
//! The protocol work (envelope, ids, errors) belongs to the SDK, so this module
//! only carries the platform's side: which nodes exist, what they expose, and how
//! a plan step becomes an `geo.execute` call.
//!
//! Nodes are configured, not discovered: `GH_NODES` holds a JSON array of
//! `{"id","url","label"}`. A fresh deployment has none, and the executor says so
//! instead of pretending a card ran.

use std::time::{Duration, Instant};

use geonexus_core::transport::StdHttpTransport;
use geonexus_core::GeoMcpClient;
use serde_json::{json, Value};

use crate::store::Shared;
use crate::value;

/// A node the platform may send work to.
#[derive(Debug, Clone)]
pub struct Node {
    pub id: String,
    pub url: String,
    pub label: String,
    /// `x-api-key` the node expects; every `geo.execute` call is refused without
    /// one. `geo.health` and `geo.capabilities` answer without it.
    pub key: Option<String>,
}

/// The peers this deployment is configured to use, as `GH_PEERS=id=url,id=url`.
///
/// Defaults mirror the TypeScript server: the GGPG node, the local OGE bridge,
/// and the GeoKG node. `GH_NODES` (a JSON array) can add nodes with labels.
/// Nodes that joined at runtime — a workspace's computer, not a configured peer.
///
/// They live in memory on purpose: the endpoint and the key belong to a person
/// who is connected right now, and the connector re-registers itself when it
/// reconnects. A restart forgets them; it does not leave a stale address behind.
static DYNAMIC: std::sync::OnceLock<std::sync::Mutex<Vec<Node>>> = std::sync::OnceLock::new();

fn dynamic() -> &'static std::sync::Mutex<Vec<Node>> {
    DYNAMIC.get_or_init(|| std::sync::Mutex::new(Vec::new()))
}

pub fn register_dynamic(node: Node) {
    let mut list = dynamic().lock().unwrap_or_else(|e| e.into_inner());
    list.retain(|n| n.id != node.id);
    list.push(node);
}

pub fn unregister_dynamic(node_id: &str) {
    let mut list = dynamic().lock().unwrap_or_else(|e| e.into_inner());
    list.retain(|n| n.id != node_id);
}

pub fn dynamic_nodes() -> Vec<Node> {
    dynamic().lock().map(|l| l.clone()).unwrap_or_default()
}

pub fn configured() -> Vec<Node> {
    let mut nodes: Vec<Node> = Vec::new();
    let default_peers = format!(
        "ggpg={},oge={},geokg={}",
        std::env::var("GGPG_NODE_URL").unwrap_or_else(|_| "http://100.83.183.86:9861".into()),
        std::env::var("OGE_BRIDGE_URL").unwrap_or_else(|_| "http://127.0.0.1:8793".into()),
        std::env::var("GEOKG_NODE_URL").unwrap_or_else(|_| "http://100.83.183.86:9871".into()),
    );
    let raw = std::env::var("GH_PEERS").unwrap_or(default_peers);
    for entry in raw.split(',').map(str::trim).filter(|e| !e.is_empty()) {
        let Some((id, url)) = entry.split_once('=') else { continue };
        nodes.push(Node {
            id: id.trim().to_string(),
            url: url.trim().trim_end_matches('/').to_string(),
            label: id.trim().to_string(),
            key: key_for(id.trim()),
        });
    }
    // `GH_NODES` adds nodes that are not peers (a workspace node, a test double).
    if let Ok(extra) = std::env::var("GH_NODES") {
        if let Ok(list) = serde_json::from_str::<Vec<Value>>(&extra) {
            for entry in list {
                let Some(url) = entry.get("url").and_then(Value::as_str) else { continue };
                let Some(id) = entry.get("id").and_then(Value::as_str) else { continue };
                if nodes.iter().any(|n| n.id == id) {
                    continue;
                }
                nodes.push(Node {
                    id: id.to_string(),
                    url: url.trim_end_matches('/').to_string(),
                    label: entry
                        .get("label")
                        .and_then(Value::as_str)
                        .unwrap_or(id)
                        .to_string(),
                    key: entry
                        .get("key")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .or_else(|| key_for(id)),
                });
            }
        }
    }
    // A connected workspace computer is a node like any other, while it is here.
    for node in dynamic_nodes() {
        if !nodes.iter().any(|n| n.id == node.id) {
            nodes.push(node);
        }
    }
    nodes
}

/// A node's key: `GH_NODE_KEY_<ID>` first, then `~/.config/geonexus/<id>.key`.
/// Keys are never read from the repository.
pub fn key_for(id: &str) -> Option<String> {
    let env_name = format!("GH_NODE_KEY_{}", id.to_uppercase().replace('-', "_"));
    if let Ok(key) = std::env::var(&env_name) {
        if !key.trim().is_empty() {
            return Some(key.trim().to_string());
        }
    }
    if let Ok(key) = std::env::var("GH_NODE_KEY") {
        if !key.trim().is_empty() {
            return Some(key.trim().to_string());
        }
    }
    // GeoHarness's own two nodes share the registry write key (geode/main.py
    // passes `GH_REGISTRY_KEY` as their API key). A deployment that only sets
    // that variable must still reach them.
    if matches!(id, "gh-data-01" | "gh-compute-01") {
        if let Ok(key) = std::env::var("GH_REGISTRY_KEY") {
            if !key.trim().is_empty() {
                return Some(key.trim().to_string());
            }
        }
    }
    let home = std::env::var("HOME").ok()?;
    std::fs::read_to_string(format!("{home}/.config/geonexus/{id}.key"))
        .ok()
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty())
}

/// `geo.execute` with the historical short wait used by non-run callers.
pub fn execute(node: &Node, params: Value) -> CallResult {
    execute_with_timeout(node, params, 60)
}

pub fn find(node_id: &str) -> Option<Node> {
    configured().into_iter().find(|n| n.id == node_id)
}

/// What a `geo.execute` returned, or why it failed.
pub struct CallResult {
    pub ok: bool,
    pub result: Value,
    pub error: Option<String>,
    /// Present when a long call ran as a node job and had to be polled.
    pub job: Option<Value>,
}

/// Whether the node's TCP endpoint accepts a connection within `budget`.
///
/// `execute_with_timeout` sets read/write timeouts on the SDK transport, but
/// that transport uses `TcpStream::connect` without a timeout. A node whose
/// address is routed nowhere (an unreachable private network) can therefore
/// hold a short advisory call for a minute or more. Optional knowledge calls
/// check this fast preflight first and fail open instead.
pub fn reachable_within(node: &Node, budget: std::time::Duration) -> bool {
    use std::net::{TcpStream, ToSocketAddrs};
    let Some(rest) = node.url.strip_prefix("http://") else {
        // The bundled SDK has no TLS; an https endpoint would fail anyway.
        return false;
    };
    let authority = rest.split('/').next().unwrap_or(rest).trim();
    if authority.is_empty() {
        return false;
    }
    let host_port = if authority.starts_with('[') {
        if authority.ends_with(']') {
            format!("{authority}:80")
        } else {
            authority.to_string()
        }
    } else if authority
        .rsplit_once(':')
        .map(|(_, port)| !port.is_empty() && port.chars().all(|c| c.is_ascii_digit()))
        .unwrap_or(false)
    {
        authority.to_string()
    } else {
        format!("{authority}:80")
    };
    let Ok(addresses) = host_port.to_socket_addrs() else {
        return false;
    };
    let deadline = std::time::Instant::now() + budget;
    for address in addresses {
        let now = std::time::Instant::now();
        if now >= deadline {
            break;
        }
        let remaining = deadline.saturating_duration_since(now);
        if TcpStream::connect_timeout(
            &address,
            remaining.max(std::time::Duration::from_millis(50)),
        )
        .is_ok()
        {
            return true;
        }
    }
    false
}

fn require_reachable(node: &Node, budget: Duration) -> Result<(), String> {
    if !node.url.starts_with("http://") {
        // The bundled SDK has no TLS; let its normal unsupported-scheme error
        // be the one the caller sees.
        return Ok(());
    }
    if reachable_within(node, budget) {
        Ok(())
    } else {
        Err(format!("node {} is not reachable", node.id))
    }
}

/// `geo.execute` on one node, with a caller-chosen wait limit.
///
/// The TypeScript client waits up to card.timeoutS or 600 s for a call; a 60 s
/// limit cut off legitimate zonal operations. Retries are handled by the
/// executor, which knows the card's retry policy.
pub fn execute_with_timeout(node: &Node, params: Value, timeout_s: u64) -> CallResult {
    // The bundled SDK's TcpStream::connect has no connect timeout. A dead or
    // unrouted node would otherwise hold every caller for the OS connect
    // timeout (often 60+ s), including the optional GeoKG calls and the
    // gazetteer lookup in the chat parser. Fail fast on an unreachable endpoint;
    // a node that accepts TCP keeps its own read/write timeout below.
    if let Err(error) = require_reachable(
        node,
        Duration::from_millis(timeout_s.saturating_mul(1000).clamp(250, 1500)),
    ) {
        return CallResult {
            ok: false,
            result: Value::Null,
            error: Some(error),
            job: None,
        };
    }
    let transport = StdHttpTransport::with_timeout(Duration::from_secs(timeout_s.max(1)));
    let client = match &node.key {
        Some(key) => GeoMcpClient::new(&node.url, &transport).with_api_key(key.clone()),
        None => GeoMcpClient::new(&node.url, &transport),
    };
    let Some(as_sdk) = value::to_sdk(&params) else {
        return CallResult {
            ok: false,
            result: Value::Null,
            error: Some("the call payload is not JSON".into()),
            job: None,
        };
    };
    match client.execute(as_sdk) {
        Ok(result) => CallResult {
            ok: true,
            result: value::from_sdk(&result),
            error: None,
            job: None,
        },
        Err(error) => CallResult {
            ok: false,
            result: Value::Null,
            error: Some(error.to_string()),
            job: None,
        },
    }
}

fn send_call(node: &Node, payload: Value, timeout: Duration) -> Result<Value, String> {
    require_reachable(node, Duration::from_millis(1200))?;
    let transport = StdHttpTransport::with_timeout(timeout);
    let client = match &node.key {
        Some(key) => GeoMcpClient::new(&node.url, &transport).with_api_key(key.clone()),
        None => GeoMcpClient::new(&node.url, &transport),
    };
    let Some(as_sdk) = value::to_sdk(&payload) else {
        return Err("the call payload is not JSON".into());
    };
    client.execute(as_sdk).map(|r| value::from_sdk(&r)).map_err(|e| e.to_string())
}

fn wait_seconds() -> f64 {
    std::env::var("GH_NODE_WAIT_S")
        .ok()
        .and_then(|v| v.parse::<f64>().ok())
        .unwrap_or(20.0)
        .max(0.2)
}

fn has_job_skill(capabilities: &Value) -> bool {
    capabilities
        .get("skills")
        .and_then(Value::as_array)
        .map(|skills| {
            skills.iter().any(|s| {
                s.get("name").and_then(Value::as_str) == Some("job.status")
                    || s.as_str() == Some("job.status")
            })
        })
        .unwrap_or(false)
}

fn runs_jobs(node: &Node) -> bool {
    if std::env::var("GH_NODE_JOBS").map(|v| v == "0").unwrap_or(false) {
        return false;
    }
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, (Instant, bool)>>,
    > = std::sync::OnceLock::new();
    let cache = CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    if let Ok(map) = cache.lock() {
        if let Some((at, ok)) = map.get(&node.url) {
            if at.elapsed() < Duration::from_secs(600) {
                return *ok;
            }
        }
    }
    let ok = capabilities(node).map(|c| has_job_skill(&c)).unwrap_or(false);
    if let Ok(mut map) = cache.lock() {
        map.insert(node.url.clone(), (Instant::now(), ok));
    }
    ok
}

fn job_of(result: &Value) -> Option<&Value> {
    result
        .pointer("/outputs/job")
        .or_else(|| result.get("job"))
        .filter(|j| j.is_object())
}

/// `geo.execute` for a plan step, using the node's job protocol when it has one.
///
/// The TypeScript client sends `_async` and long-polls `job.status` when the node
/// offers that skill. Nodes without it take the old synchronous path. The
/// timeout is the total wall-clock budget, not each poll.
pub fn execute_run(node: &Node, mut params: Value, timeout_s: u64) -> CallResult {
    if !runs_jobs(node) {
        return execute_with_timeout(node, params, timeout_s);
    }
    let wait = wait_seconds();
    // The node wrapper reads `_async` from the skill's own params object (the
    // same place as `inputs`, `out_dir`, ...), not from the outer GeoMCP call.
    if let Some(object) = params.as_object_mut() {
        let inner = object.entry("params").or_insert_with(|| json!({}));
        if let Some(inner) = inner.as_object_mut() {
            inner.insert("_async".into(), json!({ "wait_s": wait }));
        }
    }
    let started = Instant::now();
    let deadline = started + Duration::from_secs(timeout_s.max(1));
    let poll_timeout = Duration::from_secs_f64((wait + 20.0).max(1.0));
    let mut result = match send_call(node, params, poll_timeout) {
        Ok(v) => v,
        Err(e) => {
            return CallResult { ok: false, result: Value::Null, error: Some(e), job: None };
        }
    };
    let mut polls = 0u64;
    let mut misses = 0u32;
    loop {
        let Some(job) = job_of(&result) else { break };
        if job.get("status").and_then(Value::as_str) != Some("running") {
            break;
        }
        if Instant::now() >= deadline {
            let id = job.get("id").and_then(Value::as_str).unwrap_or("?");
            return CallResult {
                ok: false,
                result: Value::Null,
                error: Some(format!("job {id} on {} timed out after {} s", node.id, timeout_s)),
                job: Some(json!({ "id": id, "elapsedS": started.elapsed().as_secs_f64(), "polls": polls })),
            };
        }
        let Some(id) = job.get("id").and_then(Value::as_str).map(str::to_string) else {
            return CallResult {
                ok: false,
                result: Value::Null,
                error: Some(format!("{} returned a running job without an id", node.id)),
                job: None,
            };
        };
        polls += 1;
        let poll = json!({
            "skill": "job.status",
            "geocards": [],
            "params": { "job": id, "wait_s": wait },
        });
        match send_call(node, poll, poll_timeout) {
            Ok(v) => {
                result = v;
                misses = 0;
            }
            Err(e) => {
                if e.contains("unknown job") {
                    return CallResult {
                        ok: false,
                        result: Value::Null,
                        error: Some(format!("job {id} on {} was lost: {e}", node.id)),
                        job: Some(json!({ "id": id, "polls": polls })),
                    };
                }
                misses += 1;
                if misses > 6 {
                    return CallResult {
                        ok: false,
                        result: Value::Null,
                        error: Some(format!("job {id} polling on {} failed: {e}", node.id)),
                        job: Some(json!({ "id": id, "polls": polls })),
                    };
                }
                std::thread::sleep(Duration::from_secs(u64::from(2 * misses)));
            }
        }
    }
    let job = if polls > 0 {
        let status = job_of(&result).cloned();
        let elapsed = status
            .as_ref()
            .and_then(|j| j.get("elapsed_s"))
            .and_then(Value::as_f64)
            .unwrap_or_else(|| started.elapsed().as_secs_f64());
        Some(json!({
            "id": status.as_ref().and_then(|j| j.get("id")).and_then(Value::as_str).unwrap_or(""),
            "elapsedS": elapsed,
            "polls": polls,
        }))
    } else {
        None
    };
    CallResult { ok: true, result, error: None, job }
}

/// One HTTP attempt at a result file a node kept on its own host, streaming
/// the body into a private temp file and renaming it into place only after a
/// complete read.
///
/// Streaming matters for slow peers: reqwest's blocking `.bytes()` applies the
/// client timeout to the whole body, so a large raster that is still arriving
/// after 600 s fails with "error decoding response body". `Read` applies that
/// timeout to each read instead, allowing a transfer above 600 s as long as
/// bytes keep arriving. The caller still retries outright failures.
fn fetch_artifact_once(
    client: &reqwest::blocking::Client,
    url: &reqwest::Url,
    key: Option<&str>,
    path: &str,
    dest: &std::path::Path,
) -> Result<u64, String> {
    let name = path.rsplit('/').next().unwrap_or(path);
    let mut req = client.get(url.clone());
    if let Some(key) = key {
        req = req.header("x-api-key", key);
    }
    let mut response = req
        .send()
        .map_err(|e| format!("fetching {name} from {url} failed: {e}"))?;
    if !response.status().is_success() {
        let status = response.status();
        return Err(format!(
            "fetching {name} from {url} -> HTTP {status}: {}",
            response.text().unwrap_or_default().chars().take(160).collect::<String>()
        ));
    }
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    // Two steps may race to bring the same artifact back. Write a private temp
    // file first and rename it into place, so no reader can observe a partially
    // written file.
    static NEXT_TMP: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let temp = dest.with_file_name(format!(
        ".{}.{}.{}.tmp",
        dest.file_name().map(|n| n.to_string_lossy()).unwrap_or_default(),
        std::process::id(),
        NEXT_TMP.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    let mut file = std::fs::File::create(&temp).map_err(|e| e.to_string())?;
    match std::io::copy(&mut response, &mut file) {
        Ok(bytes) => {
            drop(file);
            if let Err(error) = std::fs::rename(&temp, dest) {
                let _ = std::fs::remove_file(&temp);
                return Err(error.to_string());
            }
            Ok(bytes)
        }
        Err(error) => {
            drop(file);
            let _ = std::fs::remove_file(&temp);
            Err(format!("fetching {name} from {url} failed while streaming: {error}"))
        }
    }
}

/// Copy a result file a node kept on its own host (`GET /artifact`, with the
/// node's key when it has one). Mirrors the TypeScript adapter's fetchArtifact
/// but streams the body instead of buffering it.
///
/// Artifact downloads are retried on their own: a node can close a result
/// transfer mid-body while it is busy, and the caller would otherwise carry a
/// remote path into a local operator that cannot read it. This is separate from
/// the authored `call` retry policy because no card is involved here.
pub fn fetch_artifact(node: &Node, path: &str, dest: &std::path::Path) -> Result<u64, String> {
    // reqwest's blocking client owns a runtime; creating/dropping it on a Tokio
    // worker panics ("Cannot drop a runtime in a context where blocking is not
    // allowed"). The executor calls us from async handlers, so the whole fetch
    // moves to a plain OS thread (the same is true for registry writes).
    let base_url = node.url.clone();
    let key = node.key.clone();
    let path = path.to_string();
    let dest = dest.to_path_buf();
    std::thread::spawn(move || -> Result<u64, String> {
        let timeout_s = std::env::var("GH_ARTIFACT_TIMEOUT_S")
            .ok()
            .and_then(|v| v.parse::<f64>().ok())
            .filter(|v| *v > 0.0)
            .unwrap_or(600.0);
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs_f64(timeout_s))
            .build()
            .map_err(|e| e.to_string())?;
        let mut url = reqwest::Url::parse(&format!("{}/artifact", base_url.trim_end_matches('/')))
            .map_err(|e| e.to_string())?;
        url.query_pairs_mut().append_pair("path", &path);
        let attempts = std::env::var("GH_ARTIFACT_ATTEMPTS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(3)
            .clamp(1, 6);
        let base_ms: u64 = std::env::var("GH_RETRY_BASE_MS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(2000);
        let mut last_error = String::new();
        for attempt in 1..=attempts {
            if attempt > 1 {
                let wait = base_ms.saturating_mul(1u64 << (attempt - 2).min(4));
                std::thread::sleep(Duration::from_millis(wait));
            }
            match fetch_artifact_once(&client, &url, key.as_deref(), &path, &dest) {
                Ok(bytes) => return Ok(bytes),
                Err(error) => last_error = error,
            }
        }
        Err(format!("{last_error} (after {attempts} artifact fetch attempts)"))
    })
    .join()
    .map_err(|_| "artifact fetch thread panicked".to_string())?
}

/// `geo.capabilities`: what this node can do (skills, and the cards it publishes).
pub fn capabilities(node: &Node) -> Result<Value, String> {
    require_reachable(node, Duration::from_millis(1200))?;
    let transport = StdHttpTransport::with_timeout(Duration::from_secs(15));
    let client = match &node.key {
        Some(key) => GeoMcpClient::new(&node.url, &transport).with_api_key(key.clone()),
        None => GeoMcpClient::new(&node.url, &transport),
    };
    client
        .capabilities()
        .map(|json| value::from_sdk(&json))
        .map_err(|e| e.to_string())
}

/// `geo.describe`: the cards a node publishes, with their full contracts.
///
/// Public: a node answers this without a credential, which is what lets a peer's
/// catalogue be browsed before anyone decides to run it.
pub fn describe(node: &Node) -> Result<Value, String> {
    require_reachable(node, Duration::from_millis(1200))?;
    let transport = StdHttpTransport::with_timeout(Duration::from_secs(30));
    let client = match &node.key {
        Some(key) => GeoMcpClient::new(&node.url, &transport).with_api_key(key.clone()),
        None => GeoMcpClient::new(&node.url, &transport),
    };
    client
        .describe(geonexus_core::Json::object(Vec::<(String, geonexus_core::Json)>::new()))
        .map(|json| value::from_sdk(&json))
        .map_err(|e| e.to_string())
}

/// `geo.capabilities`: liveness and the node's self-checks.
pub fn health(node: &Node) -> Result<Value, String> {
    require_reachable(node, Duration::from_millis(1200))?;
    let transport = StdHttpTransport::with_timeout(Duration::from_secs(10));
    let client = match &node.key {
        Some(key) => GeoMcpClient::new(&node.url, &transport).with_api_key(key.clone()),
        None => GeoMcpClient::new(&node.url, &transport),
    };
    client
        .health()
        .map(|json| value::from_sdk(&json))
        .map_err(|e| e.to_string())
}

/// Fetch a peer's published knowledge (`catalog.knowledge`: case studies, papers,
/// candidate datasets) and keep it fresh.
///
/// The response is cached under `data/cache/<node>-knowledge.json` and put into
/// memory keyed by the node, so an answer uses the newest peer knowledge instead
/// of a cache file left from an earlier deployment. A peer without that skill is
/// not an error: the caller ignores this result.
pub fn refresh_knowledge(store: &Shared, node: &Node) -> Result<usize, String> {
    let call = execute_with_timeout(node, json!({ "skill": "catalog.knowledge", "params": {} }), 30);
    if !call.ok {
        return Err(call.error.unwrap_or_else(|| "catalog.knowledge failed".into()));
    }
    let outputs = call
        .result
        .get("outputs")
        .and_then(|o| o.get("outputs").or(Some(o)))
        .cloned()
        .unwrap_or(Value::Null);
    if !outputs.is_object() {
        return Err("catalog.knowledge returned no knowledge object".into());
    }
    let cases = outputs.get("cases").and_then(Value::as_array).map(Vec::len).unwrap_or(0);
    let papers = outputs.get("papers").and_then(Value::as_array).map(Vec::len).unwrap_or(0);
    if cases == 0 && papers == 0 {
        return Err("catalog.knowledge returned no cases or papers".into());
    }
    let cache = crate::files::data_dir().join("cache");
    std::fs::create_dir_all(&cache).map_err(|e| format!("knowledge cache directory: {e}"))?;
    std::fs::write(
        cache.join(format!("{}-knowledge.json", node.id)),
        serde_json::to_vec(&outputs).map_err(|e| e.to_string())?,
    )
    .map_err(|e| format!("knowledge cache: {e}"))?;
    let mut state = store.lock();
    let live = state
        .extra
        .entry("peerKnowledgeLive".to_string())
        .or_insert_with(|| json!({}));
    if let Some(map) = live.as_object_mut() {
        map.insert(node.id.clone(), outputs);
    }
    Ok(cases + papers)
}

/// The skill a card is run with.
///
/// Data cards are all read through the data node's `layer.get`, with the card
/// named in `geocards` — the binding's last segment is the card's own name on
/// that node, not a skill. Operator, model and skill cards bind to a skill by
/// name (`geomcp://gh-compute-01/zonal-stats`).
pub fn skill_of(card: &Value) -> Option<String> {
    let binding = card.get("invocable")?.get("binding")?;
    if binding.get("protocol").and_then(Value::as_str) != Some("geomcp") {
        return None;
    }
    if card.get("type").and_then(Value::as_str) == Some("data") {
        // A file of a local workspace is read through the connector's own
        // resource tool (`resource.<id>`); other data cards use layer.get.
        if let Some(tool) = card
            .pointer("/extensions/workspace/tool")
            .and_then(Value::as_str)
            .filter(|tool| !tool.is_empty())
        {
            return Some(tool.split('@').next().unwrap_or(tool).to_string());
        }
        return Some("layer.get".to_string());
    }
    if let Some(tool) = binding.get("tool").and_then(Value::as_str) {
        return Some(tool.split('@').next().unwrap_or(tool).to_string());
    }
    let uri = binding.get("uri").and_then(Value::as_str)?;
    let rest = uri.strip_prefix("geomcp://")?;
    let (_, tool) = rest.split_once('/')?;
    // `walk-service-area@0.2.0` names a version of the skill; the node has the
    // skill, not one entry per version.
    let tool = tool.split('@').next().unwrap_or(tool);
    (!tool.is_empty()).then(|| tool.to_string())
}

/// A node's GeoCard, in the platform's dialect.
///
/// The two shapes differ on purpose: a node publishes `geocard_version` with a
/// flat `name`/`description`; this platform's cards carry `discoverable` and a
/// `gc:<type>/<name>` id. A peer's cards are converted once on import, so the
/// catalogue, the search and the marketplace only ever see one dialect.

/// Fill the fields a reader expects to exist.
///
/// A node publishes what it publishes; an imported card that omits `extensions`
/// or `level` is still a valid card, but every reader would have to guard each
/// optional field. Filling them here keeps the guards out of the UI.
pub fn with_defaults(mut card: Value) -> Value {
    let composable = card.get("invocable").is_some();
    if let Some(map) = card.as_object_mut() {
        if !map.get("extensions").map(Value::is_object).unwrap_or(false) {
            map.insert("extensions".into(), serde_json::json!({}));
        }
        let discoverable = map
            .entry("discoverable")
            .or_insert_with(|| serde_json::json!({}));
        if let Some(disc) = discoverable.as_object_mut() {
            if !disc.get("coverage").map(Value::is_object).unwrap_or(false) {
                disc.insert("coverage".into(), serde_json::json!({}));
            }
        }
        if map.get("level").is_none() {
            map.insert("level".into(), serde_json::json!(2));
        }
        if map.get("composable").is_none() {
            map.insert("composable".into(), serde_json::json!(composable));
        }
    }
    card
}

pub fn from_geonode_card(raw: &Value, node: &Node) -> Option<Value> {
    let sdk = raw.get("id").and_then(Value::as_str)?;
    // `gh.data.ggpg.worldpop-1km-2020` → `gc:data/ggpg.worldpop-1km-2020`
    let local = sdk.strip_prefix("gh.")?;
    let (kind, name) = local.split_once('.')?;
    let platform_type = match raw.get("type").and_then(Value::as_str).unwrap_or(kind) {
        "data" | "model" | "skill" | "agent" | "workflow" | "knowledge" => {
            raw.get("type").and_then(Value::as_str).unwrap_or(kind)
        }
        "compute" => "operator",
        _ => "data",
    };
    let text = |key: &str| {
        raw.get(key)
            .and_then(Value::as_str)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
    };
    let keywords: Vec<String> = raw
        .get("tags")
        .and_then(Value::as_array)
        .map(|tags| {
            tags.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    // A tag that is a GeoKG concept ("population.count") is used as one.
    let concepts: Vec<String> = keywords
        .iter()
        .filter(|tag| tag.contains('.') && !tag.contains('/'))
        .cloned()
        .collect();
    let bbox = raw
        .get("spatial")
        .and_then(|s| s.get("bbox"))
        .cloned()
        .unwrap_or(Value::Null);
    // The bbox is in the asset's own CRS (the SDK declares it that way): keep the
    // CRS with the coverage, and on the output, so a request can be expressed in
    // it instead of being compared with it.
    let crs = raw
        .get("spatial")
        .and_then(|s| s.get("crs"))
        .and_then(Value::as_str)
        .map(str::to_string);

    let mut discoverable = serde_json::json!({
        "name": { "en": text("name").unwrap_or_else(|| name.to_string()) },
        "summary": { "en": text("description").unwrap_or_else(|| text("name").unwrap_or_default()) },
        "provider": { "id": node.id, "name": node.label, "node": node.id },
        "topics": [],
        "concepts": concepts,
        "keywords": keywords,
    });
    if !bbox.is_null() {
        let mut coverage = serde_json::json!({ "bbox": bbox });
        if let Some(crs) = &crs {
            coverage["crs"] = serde_json::json!(crs);
        }
        discoverable["coverage"] = coverage;
    }
    let mut output = serde_json::json!({
        "name": "value",
        "kind": if keywords.iter().any(|k| k == "raster") { "raster" } else { "vector" },
        "semantic": concepts.first().cloned().unwrap_or_else(|| "data.generic".to_string()),
    });
    if let Some(crs) = &crs {
        output["crs"] = serde_json::json!(crs);
    }
    if let Some(license) = text("license") {
        discoverable["license"] = serde_json::json!(license);
    }

    Some(serde_json::json!({
        "id": format!("gc:{kind}/{name}"),
        "version": raw
            .get("geocard_version")
            .and_then(Value::as_str)
            .map(|v| if v.contains('.') && v.matches('.').count() >= 2 { v.to_string() } else { format!("{v}.0") })
            .unwrap_or_else(|| "1.0.0".to_string()),
        "type": platform_type,
        "source": "public",
        "status": "public",
        "discoverable": discoverable,
        "invocable": {
            "binding": {
                "protocol": "geomcp",
                "uri": format!("geomcp://{}/{name}", node.id),
            },
            "auth": "public",
            "inputs": [],
            "outputs": [output],
            "params": [],
        },
        "evaluation": { "runs": 0, "ratings": 0 },
    }))
}

/// The card id as a node knows it: `gc:data/osm-bus-stops` → `gh.data.osm-bus-stops`.
///
/// The platform's ids are `gc:<type>/<name>`; the nodes' registry uses
/// `gh.<type>.<name>` (doubles as a DNS-safe name). Both sides mean the same
/// card, and the nodes only answer to their spelling.
pub fn sdk_id(card_id: &str) -> String {
    format!(
        "gh.{}",
        card_id
            .strip_prefix("gc:")
            .unwrap_or(card_id)
            .replace('/', ".")
    )
}

fn cache_path(node_id: &str) -> std::path::PathBuf {
    let base = std::env::var("GH_DATA_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|_| std::path::PathBuf::from("data"));
    base.join("cache").join(format!("{node_id}-catalog.json"))
}

fn read_cached_cards(node_id: &str) -> Option<Vec<Value>> {
    let text = std::fs::read_to_string(cache_path(node_id)).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    Some(value.get("cards")?.as_array()?.clone())
}

fn write_cached_cards(node_id: &str, cards: &[Value]) {
    let path = cache_path(node_id);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let value = serde_json::json!({ "node": node_id, "cards": cards });
    if let Ok(text) = serde_json::to_string(&value) {
        let _ = std::fs::write(path, text);
    }
}

fn is_builtin_node(id: &str) -> bool {
    matches!(id, "gh-data-01" | "gh-compute-01")
}

fn merge_cards(store: &Shared, node_id: &str, cards: &[Value]) -> Result<usize, String> {
    let mut state = store.lock();
    let mut imported = 0usize;
    let mut changed = false;
    for card in cards {
        let Some(id) = card.get("id").and_then(Value::as_str) else { continue };
        match state.cards.iter().position(|c| c.get("id").and_then(Value::as_str) == Some(id)) {
            // The built-in GeoNodes publish a generic conversion of the seed
            // cards (all quantities become `data.generic`). The seed cards carry
            // the real semantics, so an existing seed card is never overwritten
            // by an import from those nodes.
            Some(_) if is_builtin_node(node_id) => continue,
            Some(index) => {
                if state.cards[index] != *card {
                    state.cards[index] = card.clone();
                    changed = true;
                }
            }
            None => {
                state.cards.push(card.clone());
                changed = true;
            }
        }
        imported += 1;
    }
    if changed {
        store.save(&state).map_err(|e| e.to_string())?;
    }
    Ok(imported)
}

/// Import a peer's catalogue. A cached catalogue (the TypeScript server's last
/// good one, under `data/cache/`) is used first so a restart does not wait on a
/// slow peer; `import_catalog_live` is the explicit refresh path (the node reload
/// endpoint).
pub fn import_catalog(store: &Shared, node: &Node) -> Result<Value, String> {
    if let Some(mut cards) = read_cached_cards(&node.id) {
        cards.retain(|card| !skip_built_in_skill(&node.id, card));
        let imported = merge_cards(store, &node.id, &cards)?;
        return Ok(serde_json::json!({
            "node": node.id, "imported": imported, "rejected": [], "via": "cache"
        }));
    }
    import_catalog_live(store, node)
}

/// The built-in local GeoNodes publish their operator catalogue as generic
/// `skill` cards. The TypeScript server imports them through the registry as
/// operators, and it keeps its own `gc:skill/uncertainty-note` (with its public
/// `report.uncertainty` output). Importing these skill cards would shadow that
/// card with a generic output and add duplicate skills to the catalogue.
fn skip_built_in_skill(node_id: &str, raw: &Value) -> bool {
    matches!(node_id, "gh-data-01" | "gh-compute-01")
        && raw.get("type").and_then(Value::as_str) == Some("skill")
}

/// Import the cards a peer publishes (`catalog.cards`) from the live node.
///
/// A peer may only publish cards bound to itself: anything pointing at another
/// node is rejected rather than trusted, which is what keeps one node from
/// speaking for another. Cards replace an existing card with the same id, so a
/// re-import is a refresh, not a duplicate.
pub fn import_catalog_live(store: &Shared, node: &Node) -> Result<Value, String> {
    let call = execute(node, serde_json::json!({ "skill": "catalog.cards", "params": {} }));
    if !call.ok {
        // A node that serves a public `geo.describe` but refuses the keyed
        // `catalog.cards` still publishes its cards: read them that way, and
        // convert them, rather than reporting an empty catalogue.
        let described = describe(node)?;
        let cards = described
            .get("geocards")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if cards.is_empty() {
            return Err(call.error.unwrap_or_else(|| "the node refused the call".into()));
        }
        let mut state = store.lock();
        let mut imported = 0usize;
        let mut changed = false;
        let mut rejected: Vec<String> = Vec::new();
        for raw in &cards {
            if skip_built_in_skill(&node.id, raw) {
                continue;
            }
            match from_geonode_card(raw, node).map(with_defaults) {
                Some(card) => {
                    let id = card.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                    match state
                        .cards
                        .iter()
                        .position(|c| c.get("id").and_then(Value::as_str) == Some(id.as_str()))
                    {
                        Some(_) if is_builtin_node(&node.id) => continue,
                        Some(index) => {
                            if state.cards[index] != card {
                                state.cards[index] = card;
                                changed = true;
                            }
                        }
                        None => {
                            state.cards.push(card);
                            changed = true;
                        }
                    }
                    imported += 1;
                }
                None => rejected.push(
                    raw.get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("?")
                        .to_string()
                        + ": not a card id this platform can name",
                ),
            }
        }
        let cached: Vec<Value> = state
            .cards
            .iter()
            .filter(|card| {
                card.pointer("/invocable/binding/uri")
                    .and_then(Value::as_str)
                    .map(|uri| uri.starts_with(&format!("geomcp://{}/", node.id)))
                    .unwrap_or(false)
            })
            .cloned()
            .collect();
        if changed {
            store.save(&state).map_err(|e| e.to_string())?;
        }
        write_cached_cards(&node.id, &cached);
        return Ok(serde_json::json!({ "node": node.id, "imported": imported, "rejected": rejected, "via": "geo.describe" }));
    }
    // A node returns its catalogue inside the execute envelope: `outputs.cards`
    // for the OGE bridge, `geocards` for nodes that follow the SDK's naming, and
    // a plain `cards` for the simplest implementations.
    let cards = call
        .result
        .get("outputs")
        .and_then(|o| o.get("cards"))
        .or_else(|| call.result.get("geocards"))
        .or_else(|| call.result.get("cards"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut imported = 0usize;
    let mut changed = false;
    let mut rejected: Vec<String> = Vec::new();

    let mut state = store.lock();
    for raw in cards {
        if skip_built_in_skill(&node.id, &raw) {
            continue;
        }
        let id = raw
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("?")
            .to_string();
        let bound_here = raw
            .get("invocable")
            .and_then(|i| i.get("binding"))
            .and_then(|b| b.get("uri"))
            .and_then(Value::as_str)
            .map(|uri| uri.starts_with(&format!("geomcp://{}/", node.id)))
            .unwrap_or(false);
        if !bound_here {
            rejected.push(format!("{id}: bound to another node"));
            continue;
        }
        let checked = crate::cards::check_card(&raw);
        let Some(card) = checked.card.map(with_defaults) else {
            let first = checked
                .checks
                .iter()
                .find(|c| c.severity == "error")
                .map(|c| c.message.clone())
                .unwrap_or_else(|| "invalid card".into());
            rejected.push(format!("{id}: {first}"));
            continue;
        };
        match state
            .cards
            .iter()
            .position(|c| c.get("id").and_then(Value::as_str) == Some(id.as_str()))
        {
            Some(_) if is_builtin_node(&node.id) => continue,
            Some(index) => {
                if state.cards[index] != card {
                    state.cards[index] = card;
                    changed = true;
                }
            }
            None => {
                state.cards.push(card);
                changed = true;
            }
        }
        imported += 1;
    }
    let cached: Vec<Value> = state
        .cards
        .iter()
        .filter(|card| {
            card.pointer("/invocable/binding/uri")
                .and_then(Value::as_str)
                .map(|uri| uri.starts_with(&format!("geomcp://{}/", node.id)))
                .unwrap_or(false)
        })
        .cloned()
        .collect();
    if changed {
        store.save(&state).map_err(|e| e.to_string())?;
    }
    write_cached_cards(&node.id, &cached);
    Ok(serde_json::json!({
        "node": node.id,
        "imported": imported,
        "rejected": rejected,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_binding_names_its_skill() {
        let card = serde_json::json!({
            "invocable": { "binding": { "protocol": "geomcp", "uri": "geomcp://ggpg/layer.get" } }
        });
        assert_eq!(skill_of(&card).as_deref(), Some("layer.get"));
    }

    #[test]
    fn a_job_descriptor_is_read_from_the_node_result() {
        let result = json!({ "outputs": { "job": { "id": "j1", "status": "running" } }, "checks": [] });
        let job = job_of(&result).expect("job");
        assert_eq!(job.get("id").and_then(Value::as_str), Some("j1"));
        assert_eq!(job.get("status").and_then(Value::as_str), Some("running"));
        assert!(job_of(&json!({ "outputs": [] })).is_none());
    }

    #[test]
    fn a_non_geomcp_binding_names_nothing() {
        let card = serde_json::json!({
            "invocable": { "binding": { "protocol": "local", "uri": "local://x" } }
        });
        assert_eq!(skill_of(&card), None);
    }

    #[test]
    #[cfg(unix)]
    fn an_unchanged_catalogue_does_not_rewrite_the_state_file() {
        use crate::store::SharedState;
        use gh_store::State;
        use std::os::unix::fs::PermissionsExt;
        use std::sync::Arc;
        use std::time::{SystemTime, UNIX_EPOCH};

        let card = serde_json::json!({
            "id": "gc:agent/noop-import-test",
            "type": "agent",
            "name": "noop import test"
        });
        let mut state = State::fresh();
        state.cards.push(card.clone());
        let dir = std::env::temp_dir().join(format!(
            "gh-noop-import-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("store.json");
        state.save(&path).unwrap();
        let shared: Shared = Arc::new(SharedState::new(state, &path));

        // A save would need to create its temporary file in this directory.
        // The unchanged catalogue must not reach that write path at all.
        let mut permissions = std::fs::metadata(&dir).unwrap().permissions();
        permissions.set_mode(0o555);
        std::fs::set_permissions(&dir, permissions).unwrap();
        let result = merge_cards(&shared, "test-peer", &[card]);
        let mut permissions = std::fs::metadata(&dir).unwrap().permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&dir, permissions).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(result.unwrap(), 1);
    }

    #[test]
    fn a_transient_artifact_transfer_is_retried() {
        use std::io::{ErrorKind, Read, Write};
        use std::net::TcpListener;
        use std::time::{Duration, Instant};
        let _guard = crate::test_env::lock();
        let previous = std::env::var("GH_RETRY_BASE_MS").ok();
        std::env::set_var("GH_RETRY_BASE_MS", "10");
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let client_started = Instant::now();
            let mut served = 0usize;
            while served < 2 && client_started.elapsed() < Duration::from_secs(5) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let mut request = [0u8; 2048];
                        let _ = stream.read(&mut request);
                        if served == 0 {
                            let _ = stream.write_all(
                                b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                            );
                        } else {
                            let _ = stream.write_all(
                                b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nbody",
                            );
                        }
                        served += 1;
                    }
                    Err(error) if error.kind() == ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });
        let node = Node {
            id: "retry".into(),
            url: format!("http://{addr}"),
            label: "retry".into(),
            key: None,
        };
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("artifact.bin");
        let bytes = fetch_artifact(&node, "remote/result.bin", &dest).expect("retried fetch");
        assert_eq!(bytes, 4);
        assert_eq!(std::fs::read(&dest).unwrap(), b"body");
        server.join().unwrap();
        match previous {
            Some(value) => std::env::set_var("GH_RETRY_BASE_MS", value),
            None => std::env::remove_var("GH_RETRY_BASE_MS"),
        }
    }

    #[test]
    fn peers_come_from_the_environment_and_get_a_default_oauth_free_key_lookup() {
        // The environment is process-wide; take the shared lock so no other
        // test sets or clears these variables underneath this one.
        let _guard = crate::test_env::lock();
        std::env::set_var("GH_PEERS", "ggpg=http://127.0.0.1:9");
        std::env::set_var("GH_NODES", r#"[{"id":"tmp","url":"http://127.0.0.1:8","label":"T"}]"#);
        std::env::set_var("GH_NODE_KEY_GGPG", "secret-key");
        let nodes = configured();
        let ids: Vec<&str> = nodes.iter().map(|n| n.id.as_str()).collect();
        assert!(ids.contains(&"ggpg") && ids.contains(&"tmp"), "{ids:?}");
        let ggpg = find("ggpg").unwrap();
        assert_eq!(ggpg.url, "http://127.0.0.1:9");
        assert_eq!(ggpg.key.as_deref(), Some("secret-key"));
        assert!(find("nope").is_none());
        std::env::remove_var("GH_PEERS");
        std::env::remove_var("GH_NODES");
        std::env::remove_var("GH_NODE_KEY_GGPG");
    }

    #[test]
    fn reachability_preflight_accepts_a_listening_node_and_refuses_a_closed_port() {
        use std::net::TcpListener;
        use std::time::Duration;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let node = Node {
            id: "reachable".into(),
            url: format!("http://{address}"),
            label: "reachable".into(),
            key: None,
        };
        assert!(reachable_within(&node, Duration::from_millis(500)));
        drop(listener);
        assert!(!reachable_within(&node, Duration::from_millis(300)));
    }
}
