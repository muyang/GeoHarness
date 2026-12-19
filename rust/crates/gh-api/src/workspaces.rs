//! Workspaces: where a project's work is kept.
//!
//! A **cloud** workspace is a folder on this server (`data/workspaces/<id>`); a
//! **local** one is a folder on the owner's computer, served by a connector that
//! authenticates with a one-time token and keeps a lease by heartbeating.
//!
//! Both carry the same layout (`geoharness.workspace/1`): `workspace.json`,
//! `data/`, `cards/`, `tasks/`, `reports/`. That sameness is the point — moving
//! work between them must not change what the work looks like.
//!
//! The Rust server can create and connect a local workspace, send its
//! open/ask/stay file policies, heartbeat the lease, load the folder's inventory
//! (`geo.describe` + `ws.profile`) into private cards, read its files through the
//! connector's resource tool, keep the connector in the dynamic node registry,
//! queue the outbox the connector pulls, and persist the per-workspace node key
//! across a restart.

use gh_core::User;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::error::ApiError;
use crate::store::Shared;

fn now() -> String {
    gh_core::now_iso()
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn iso_from_ms(ms: i64) -> String {
    // Seconds are enough for a lease deadline and avoid a chrono format string.
    let secs = ms / 1000;
    match chrono::DateTime::from_timestamp(secs, 0) {
        Some(at) => at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        None => now(),
    }
}

fn parse_iso(text: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|at| at.timestamp_millis())
}

pub const LAYOUT: &str = "geoharness.workspace/1";
/// A connector that has not reported for this long is shown as offline.
const LEASE_S: i64 = 90;

fn workspaces<'a>(state: &'a mut gh_store::State) -> &'a mut Vec<Value> {
    state
        .extra
        .entry("workspaces".to_string())
        .or_insert_with(|| json!([]));
    state
        .extra
        .get_mut("workspaces")
        .and_then(Value::as_array_mut)
        .expect("workspaces is an array")
}

fn hash(token: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(token.as_bytes());
    format!("{:x}", hasher.finalize())
}

fn secrets_dir() -> PathBuf {
    std::env::var("GH_SECRETS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            let home = std::env::var("HOME").unwrap_or_default();
            PathBuf::from(format!("{home}/.config/geoharness"))
        })
}

fn node_keys_path() -> PathBuf {
    secrets_dir().join("workspace-node-keys.json")
}

fn read_node_keys() -> HashMap<String, String> {
    std::fs::read(node_keys_path())
        .ok()
        .and_then(|bytes| serde_json::from_slice::<HashMap<String, String>>(&bytes).ok())
        .unwrap_or_default()
}

fn write_node_keys(keys: &HashMap<String, String>) -> Result<(), ApiError> {
    let dir = secrets_dir();
    std::fs::create_dir_all(&dir).map_err(|e| ApiError::new(500, format!("workspace keys directory: {e}")))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    let path = node_keys_path();
    let bytes = serde_json::to_vec(keys).unwrap_or_else(|_| b"{}".to_vec());
    std::fs::write(&path, bytes).map_err(|e| ApiError::new(500, format!("workspace key file: {e}")))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

static NODE_KEYS_LOCK: Mutex<()> = Mutex::new(());

fn remember_key(id: &str, key: Option<&str>) -> Result<(), ApiError> {
    let _guard = NODE_KEYS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut keys = read_node_keys();
    let changed = match key {
        Some(key) if !key.is_empty() => {
            let changed = keys.get(id).map(String::as_str) != Some(key);
            keys.insert(id.to_string(), key.to_string());
            changed
        }
        _ => keys.remove(id).is_some(),
    };
    if changed || (key.is_some() && !node_keys_path().exists()) {
        write_node_keys(&keys)?;
    }
    Ok(())
}

fn forget_key(id: &str) {
    let _guard = NODE_KEYS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut keys = read_node_keys();
    if keys.remove(id).is_some() {
        let _ = write_node_keys(&keys);
    }
}

/// Put connected computers back into the dynamic node registry after a restart.
/// The connector's key lives outside the store; the address and node id are in
/// the workspace. The connector reconnects itself too, but a node that answers
/// immediately must not be "not configured" for the first request.
pub fn restore(store: &Shared) -> usize {
    let keys = read_node_keys();
    let list: Vec<Value> = store
        .lock()
        .extra
        .get("workspaces")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut count = 0;
    for ws in list {
        if ws.get("kind").and_then(Value::as_str) != Some("local") {
            continue;
        }
        let Some(id) = ws.get("id").and_then(Value::as_str) else { continue };
        let Some(key) = keys.get(id) else { continue };
        let Some(node) = ws.get("node") else { continue };
        let Some(node_id) = node.get("id").and_then(Value::as_str) else { continue };
        let Some(endpoint) = node.get("endpoint").and_then(Value::as_str) else { continue };
        if endpoint.trim().is_empty() {
            continue;
        }
        crate::node::register_dynamic(crate::node::Node {
            id: node_id.to_string(),
            url: endpoint.trim().trim_end_matches('/').to_string(),
            label: format!("workspace {id}"),
            key: Some(key.clone()),
        });
        count += 1;
    }
    count
}

/// A workspace directory, created if it is missing.
pub fn workspace_dir(id: &str) -> PathBuf {
    PathBuf::from(std::env::var("GH_DATA_DIR").unwrap_or_else(|_| "data".into()))
        .join("workspaces")
        .join(id)
}

fn write_layout(dir: &Path, id: &str, kind: &str) {
    for sub in ["data", "cards", "tasks", "reports", "node"] {
        let _ = std::fs::create_dir_all(dir.join(sub));
    }
    let manifest = json!({
        "layout": LAYOUT,
        "id": id,
        "kind": kind,
        "createdAt": now(),
    });
    let _ = std::fs::write(
        dir.join("workspace.json"),
        serde_json::to_vec_pretty(&manifest).unwrap_or_default(),
    );
}

pub fn slug(text: &str) -> String {
    let lowered: String = text
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let trimmed = lowered.trim_matches('-').to_string();
    let cut: String = trimmed.chars().take(40).collect();
    if cut.is_empty() { "workspace".into() } else { cut }
}

fn base64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            chunk.get(1).copied().unwrap_or(0),
            chunk.get(2).copied().unwrap_or(0),
        ];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(ALPHABET[((n >> (18 - 6 * i)) & 63) as usize] as char);
            }
        }
    }
    out
}

fn random_token() -> String {
    // Two v4-ish ids concatenated: 32 hex chars of entropy, enough for a bearer
    // token that is only ever compared by hash.
    let a = gh_core::new_id("t").replace("t_", "");
    let b = gh_core::new_id("t").replace("t_", "");
    format!("{a}{b}")
}

pub fn find(store: &Shared, id: &str) -> Option<Value> {
    let state = store.lock();
    state
        .extra
        .get("workspaces")
        .and_then(Value::as_array)
        .and_then(|list| {
            list.iter()
                .find(|w| w.get("id").and_then(Value::as_str) == Some(id))
                .cloned()
        })
}

fn update<F: FnOnce(&mut Map<String, Value>)>(store: &Shared, id: &str, f: F) -> Result<Value, ApiError> {
    let mut state = store.lock();
    let list = workspaces(&mut state);
    let ws = list
        .iter_mut()
        .find(|w| w.get("id").and_then(Value::as_str) == Some(id))
        .ok_or_else(|| ApiError::not_found("unknown workspace"))?;
    let map = ws
        .as_object_mut()
        .ok_or_else(|| ApiError::not_found("unknown workspace"))?;
    f(map);
    let updated = Value::Object(map.clone());
    store.save(&state)?;
    Ok(updated)
}

/// `POST /api/projects/{id}/workspaces`: create one, and hand back the token the
/// connector needs exactly once.
pub fn create(
    store: &Shared,
    user: &User,
    project: &gh_core::Project,
    kind: &str,
    name: Option<&str>,
) -> Result<(Value, Option<String>), ApiError> {
    if !matches!(kind, "cloud" | "local") {
        return Err(ApiError::bad_request("kind must be cloud or local"));
    }
    // One workspace of each kind per owner: more is a plan question, and there is
    // no plan system in this port to answer it honestly.
    let mine = {
        let state = store.lock();
        state
            .extra
            .get("workspaces")
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .filter(|w| {
                        w.get("ownerId").and_then(Value::as_str) == Some(user.id.as_str())
                            && w.get("kind").and_then(Value::as_str) == Some(kind)
                    })
                    .count()
            })
            .unwrap_or(0)
    };
    if mine >= 1 {
        return Err(ApiError::new(
            429,
            format!("you already have a {kind} workspace; remove it first"),
        ));
    }
    let id = gh_core::new_id("ws");
    let directory = workspace_dir(&id);
    write_layout(&directory, &id, kind);
    let mut ws = json!({
        "id": id,
        "projectId": project.id,
        "ownerId": user.id,
        "kind": kind,
        "name": name.map(str::trim).filter(|n| !n.is_empty()).unwrap_or(&project.name).chars().take(80).collect::<String>(),
        "createdAt": now(),
        "node": if kind == "local" { json!({ "id": format!("local-{}", &id[3..]) }) } else { Value::Null },
        "resources": [],
        "outbox": [],
        "synced": 0,
    });
    let token = if kind == "local" {
        let token = format!("ghw_{}", base64url(random_token().as_bytes()));
        ws["tokenHash"] = json!(hash(&token));
        ws["tokenHint"] = json!(token.chars().rev().take(4).collect::<String>().chars().rev().collect::<String>());
        Some(token)
    } else {
        ws["folder"] = json!(directory.to_string_lossy());
        None
    };
    {
        let mut state = store.lock();
        let list = workspaces(&mut state);
        list.push(ws.clone());
        // The first workspace an owner creates becomes the project's main one.
        if let Some(p) = state.projects.iter_mut().find(|p| p.id == project.id) {
            if p.workspace_id.is_none() {
                p.workspace_id = Some(id.clone());
            }
        }
        store.save(&state)?;
    }
    Ok((ws, token))
}

/// The view the API returns: the token itself never comes back, only the last four
/// characters so an owner can tell two connectors apart.
pub fn public(store: &Shared, ws: &Value, viewer: &User, project_main: Option<&str>) -> Value {
    let mine = ws.get("ownerId").and_then(Value::as_str) == Some(viewer.id.as_str());
    let kind = ws.get("kind").and_then(Value::as_str).unwrap_or("");
    let mut view = json!({
        "id": ws.get("id"),
        "projectId": ws.get("projectId"),
        "kind": kind,
        "name": ws.get("name"),
        "createdAt": ws.get("createdAt"),
        "owner": ws.get("ownerId"),
        "mine": mine,
        "main": project_main == ws.get("id").and_then(Value::as_str),
    });
    if kind == "cloud" {
        let id = ws.get("id").and_then(Value::as_str).unwrap_or("");
        view["storageMB"] = json!(round1(dir_bytes(&workspace_dir(id))));
        view["layout"] = json!(LAYOUT);
    } else if mine {
        view["folder"] = ws.get("folder").cloned().unwrap_or(Value::Null);
        view["host"] = ws.get("host").cloned().unwrap_or(Value::Null);
        view["tokenHint"] = ws.get("tokenHint").cloned().unwrap_or(Value::Null);
        // Each file carries its movement policy so the page can show the same
        // open / ask / stay vocabulary the planner and the node use.
        let movement = ws.get("movement").and_then(Value::as_object).cloned().unwrap_or_default();
        let resources: Vec<Value> = ws
            .get("resources")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .map(|mut resource| {
                let id = resource.get("id").and_then(Value::as_str).unwrap_or("");
                resource["policy"] = json!(movement.get(id).and_then(Value::as_str).unwrap_or("stay"));
                resource
            })
            .collect();
        view["resources"] = Value::Array(resources);
        view["pending"] = json!(ws.get("outbox").and_then(Value::as_array).map(Vec::len).unwrap_or(0));
        view["synced"] = ws.get("synced").cloned().unwrap_or(json!(0));
    }
    if kind == "local" {
        let node = ws.get("node").cloned().unwrap_or(Value::Null);
        let last_seen = node.get("lastSeen").and_then(Value::as_str).map(str::to_string);
        let lease = last_seen.and_then(|t| {
            parse_iso(&t).map(|at| (now_ms() - at).max(0) / 1000)
        });
        view["node"] = json!({
            "id": node.get("id"),
            "online": lease.map(|s| s < LEASE_S).unwrap_or(false),
            "lastSeenS": lease,
            "revision": node.get("revision"),
            "connectedAt": node.get("connectedAt"),
        });
        view["lend"] = ws.get("lend").cloned().unwrap_or(Value::Null);
        // A connector that reports any skill beyond the two every connector has
        // can run operators; the page says so instead of showing the file as
        // unusable when it is not.
        let computes = ws
            .get("node")
            .and_then(|n| n.get("skills"))
            .and_then(Value::as_array)
            .map(|skills| {
                skills
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|s| s != "ws.profile" && s != "job.status")
            })
            .unwrap_or(false);
        view["computes"] = json!(computes);
    }
    let _ = store;
    view
}

fn round1(bytes: u64) -> f64 {
    ((bytes as f64 / 1e5).round()) / 10.0
}

fn dir_bytes(dir: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(dir) else { return 0 };
    let mut total = 0;
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            total += dir_bytes(&entry.path());
        } else {
            total += meta.len();
        }
    }
    total
}

/// `POST /api/workspaces/{id}/token`: a fresh connector token, shown once.
pub fn rotate_token(store: &Shared, id: &str, api_url: &str) -> Result<(String, String), ApiError> {
    let token = format!("ghw_{}", base64url(random_token().as_bytes()));
    let hint: String = token.chars().rev().take(4).collect::<String>().chars().rev().collect();
    let ws = update(store, id, |map| {
        map.insert("tokenHash".into(), json!(hash(&token)));
        map.insert("tokenHint".into(), json!(hint));
    })?;
    let name = ws.get("name").and_then(Value::as_str).unwrap_or("workspace");
    let command = format!(
        "python geonode/local.py serve ~/GeoHarness/{} --geoharness {} --workspace {} --token {}",
        slug(name),
        api_url,
        id,
        token
    );
    Ok((token, command))
}

/// Which workspace a connector is speaking for: the token, not the session cookie.
pub fn auth(store: &Shared, id: &str, authorization: Option<&str>) -> Result<Value, ApiError> {
    let token = authorization
        .unwrap_or("")
        .trim()
        .strip_prefix("Bearer ")
        .unwrap_or_else(|| authorization.unwrap_or("").trim())
        .to_string();
    let ws = find(store, id).ok_or_else(|| ApiError::new(401, "unknown workspace or missing token"))?;
    if ws.get("kind").and_then(Value::as_str) != Some("local") {
        return Err(ApiError::new(401, "only a local workspace connects with a token"));
    }
    let stored = ws.get("tokenHash").and_then(Value::as_str).unwrap_or("");
    if token.is_empty() || stored != hash(&token) {
        return Err(ApiError::new(401, "unknown workspace or missing token"));
    }
    Ok(ws)
}

/// The connector reporting what it is: endpoint, folder, revision, skills.
pub fn connect(store: &Shared, ws: &Value, body: &Value) -> Result<Value, ApiError> {
    let id = ws.get("id").and_then(Value::as_str).unwrap_or("");
    let endpoint = body.get("endpoint").and_then(Value::as_str).unwrap_or("").trim().trim_end_matches('/').to_string();
    if !endpoint.starts_with("http://") && !endpoint.starts_with("https://") {
        return Err(ApiError::bad_request("endpoint must be the node's base URL, e.g. http://100.64.0.2:8871"));
    }
    let expected_node = ws
        .get("node")
        .and_then(|n| n.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if let Some(given) = body.get("node_id").and_then(Value::as_str).filter(|v| !v.is_empty()) {
        if !expected_node.is_empty() && given != expected_node {
            return Err(ApiError::new(
                409,
                format!("this workspace's node is {expected_node}; the folder says {given} (start it with --workspace {id})"),
            ));
        }
    }
    let key = body.get("key").and_then(Value::as_str).map(str::trim).filter(|k| !k.is_empty());
    if let Some(key) = key {
        if key.chars().count() < 16 {
            return Err(ApiError::bad_request("the node key is missing"));
        }
        // A real connector is reachable before it is registered; a placeholder
        // endpoint used by older clients skips this check.
        if let Ok(health) = crate::node::health(&crate::node::Node {
            id: expected_node.to_string(),
            url: endpoint.clone(),
            label: String::new(),
            key: Some(key.to_string()),
        }) {
            if health.get("status").and_then(Value::as_str) != Some("ok") {
                return Err(ApiError::new(502, format!("{endpoint}/health did not answer ok")));
            }
        } else {
            return Err(ApiError::new(502, format!("GeoHarness cannot reach {endpoint}; set GH_LOCAL_HOST to an address this server can reach (Tailscale, LAN)")));
        }
    }
    if let Some(key) = key {
        remember_key(id, Some(key))?;
    }
    let update = update(store, id, |map| {
        let mut node = map
            .get("node")
            .cloned()
            .unwrap_or_else(|| json!({}));
        if body.get("endpoint").and_then(Value::as_str).is_some() {
            node["endpoint"] = json!(endpoint);
        }
        if let Some(revision) = body.get("revision") {
            node["revision"] = revision.clone();
        }
        if let Some(skills) = body.get("skills") {
            node["skills"] = skills.clone();
        }
        node["connectedAt"] = json!(now());
        node["lastSeen"] = json!(now());
        map.insert("node".into(), node);
        if let Some(folder) = body.get("folder").and_then(Value::as_str) {
            map.insert("folder".into(), json!(folder));
        }
        if let Some(host) = body.get("host").and_then(Value::as_str) {
            map.insert("host".into(), json!(host));
        }
    })?;
    // The computer is now a node the executor may call, while it stays connected.
    if !endpoint.is_empty() {
        let node_id = update
            .get("node")
            .and_then(|n| n.get("id"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if !node_id.is_empty() {
            crate::node::register_dynamic(crate::node::Node {
                id: node_id.clone(),
                url: endpoint,
                label: format!("workspace {}", id),
                key: key.map(str::to_string),
            });
        }
    }
    Ok(update)
}

/// The lease: a connector that stops heartbeating goes offline after [`LEASE_S`].
///
/// A heartbeat is also the connector's pull: whatever the project wants written on
/// that computer comes back with it, and the connector confirms what it wrote by
/// naming those paths in `synced` next time.
pub fn heartbeat(store: &Shared, ws: &Value, body: &Value) -> Result<Value, ApiError> {
    let id = ws.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    let connected = ws
        .get("node")
        .and_then(|n| n.get("connectedAt"))
        .and_then(Value::as_str)
        .is_some();
    if !connected {
        return Err(ApiError::new(409, "not connected: the connector connects first"));
    }
    let synced: Vec<String> = body
        .get("synced")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let updated = update(store, &id, |map| {
        let mut node = map.get("node").cloned().unwrap_or_else(|| json!({}));
        node["lastSeen"] = json!(now());
        if let Some(revision) = body.get("revision") {
            node["revision"] = revision.clone();
        }
        if let Some(skills) = body.get("skills") {
            node["skills"] = skills.clone();
        }
        map.insert("node".into(), node);
        // The connector's inventory: what the project may plan with.
        if let Some(resources) = body.get("resources").and_then(Value::as_array) {
            map.insert("resources".into(), json!(resources));
        }
        if !synced.is_empty() {
            let remaining: Vec<Value> = map
                .get("outbox")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .filter(|entry| {
                            entry
                                .get("path")
                                .and_then(Value::as_str)
                                .map(|path| !synced.iter().any(|s| s == path))
                                .unwrap_or(true)
                        })
                        .cloned()
                        .collect()
                })
                .unwrap_or_default();
            map.insert("outbox".into(), json!(remaining));
            let total = map.get("synced").and_then(Value::as_u64).unwrap_or(0);
            map.insert("synced".into(), json!(total + synced.len() as u64));
        }
    })?;
    // A connector that reports its inventory makes those files plannable — for the
    // owner only, which `can_see` enforces through extensions.workspace.owner.
    let mut cards = 0;
    if let Some(resources) = body.get("resources").and_then(Value::as_array) {
        cards = sync_cards(store, &updated, resources);
    }
    let pull: Vec<Value> = updated
        .get("outbox")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .take(20)
                .map(|entry| json!({ "path": entry.get("path"), "ref": entry.get("ref") }))
                .collect()
        })
        .unwrap_or_default();
    Ok(json!({
        "ok": true,
        "heartbeat_s": 20,
        "policy": node_policy(&updated),
        "pull": pull,
        "cards": cards,
    }))
}

/// `POST /api/workspaces/{id}/deliver`: put something in a local workspace's outbox
/// for its connector to write. The connector pulls it on the next heartbeat.
pub fn deliver(store: &Shared, id: &str, path: &str, reference: Value) -> Result<Value, ApiError> {
    let path = path.trim();
    if path.is_empty() {
        return Err(ApiError::bad_request("path is required"));
    }
    update(store, id, |map| {
        let mut outbox = map
            .get("outbox")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        // The same path twice is the same file: the newest entry replaces it.
        outbox.retain(|entry| entry.get("path").and_then(Value::as_str) != Some(path));
        outbox.push(json!({ "path": path, "ref": reference, "at": now() }));
        if outbox.len() > 200 {
            outbox.drain(..outbox.len() - 200);
        }
        map.insert("outbox".into(), json!(outbox));
    })
}



/// Is the computer taking part in the project right now?
///
/// `lend.until` is a deadline, not a flag: a workspace lent yesterday is not lent
/// today, and a member finding files on it again would be a surprise.
pub fn lend_active(ws: &Value) -> bool {
    ws.get("lend")
        .and_then(|l| l.get("until"))
        .and_then(Value::as_str)
        .and_then(parse_iso)
        .map(|until| until > now_ms())
        .unwrap_or(false)
}

/// May this user see or run the files on that computer?
///
/// The owner, always. Anyone else only while the owner lends the computer **and**
/// they are a member of its project — a loan is to the project, not to the world.
pub fn may_use(store: &Shared, workspace_id: &str, user: &User) -> bool {
    let Some(ws) = find(store, workspace_id) else {
        return false;
    };
    if ws.get("ownerId").and_then(Value::as_str) == Some(user.id.as_str()) {
        return true;
    }
    if !lend_active(&ws) {
        return false;
    }
    let project_id = ws.get("projectId").and_then(Value::as_str).unwrap_or("");
    let state = store.lock();
    state
        .projects
        .iter()
        .find(|p| p.id == project_id)
        .map(|p| p.members.iter().any(|m| m.user_id == user.id))
        .unwrap_or(false)
}

/// The error a member gets when a computer is not lent to them.
pub fn not_shared() -> String {
    "this computer has not been lent to you: ask its owner, or use your own workspace".into()
}

fn call_outputs(result: &Value) -> Value {
    let outputs = result.get("outputs").cloned().unwrap_or(Value::Null);
    if outputs.get("outputs").is_some() {
        outputs.get("outputs").cloned().unwrap_or(Value::Null)
    } else {
        outputs
    }
}


fn suggest_concepts(store: &Shared, text: &str) -> Vec<String> {
    let words: std::collections::HashSet<String> = text
        .to_lowercase()
        .split(|c: char| !(c.is_ascii_alphanumeric() || ('\u{4e00}'..='\u{9fff}').contains(&c)))
        .filter(|w| w.chars().count() > 2)
        .map(|w| w.trim_end_matches('s').to_string())
        .collect();
    if words.is_empty() {
        return Vec::new();
    }
    let concepts = store
        .lock()
        .extra
        .get("concepts")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut out: Vec<String> = Vec::new();
    for concept in concepts {
        let Some(id) = concept.get("id").and_then(Value::as_str) else { continue };
        let labels: Vec<String> = concept
            .get("label")
            .and_then(Value::as_object)
            .map(|m| m.values().filter_map(Value::as_str).map(str::to_string).collect())
            .unwrap_or_default();
        let matches = labels.iter().chain(std::iter::once(&id.to_string())).any(|label| {
            label
                .to_lowercase()
                .split(|c: char| !(c.is_ascii_alphanumeric() || ('\u{4e00}'..='\u{9fff}').contains(&c)))
                .filter(|w| w.chars().count() > 2)
                .any(|w| words.contains(w.trim_end_matches('s')))
        });
        if matches {
            out.push(id.to_string());
        }
        if out.len() >= 5 {
            break;
        }
    }
    out
}

fn workspace_path_of(card: &Value) -> Option<String> {
    if let Some(path) = card.pointer("/x-geonexus/path").and_then(Value::as_str) {
        return Some(path.to_string());
    }
    let description = card.get("description").and_then(Value::as_str)?;
    let token = description.split_whitespace().next()?.trim_matches(|c: char| matches!(c, ',' | ';' | ':' | '"' | '\''));
    let lower = token.to_lowercase();
    if lower.ends_with(".geojson") || lower.ends_with(".csv") {
        Some(token.to_string())
    } else {
        None
    }
}

fn license_of(card: &Value) -> Option<String> {
    match card.get("license") {
        Some(Value::String(text)) if !text.trim().is_empty() => Some(text.clone()),
        Some(Value::Object(map)) => map
            .get("name")
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| map.get("id").and_then(Value::as_str).map(str::to_string)),
        _ => None,
    }
}

/// Load a local workspace's inventory into the store and cards.
///
/// The connector computes the description of its files (`ws.profile`), so the
/// server learns counts, extents and a hash without reading the data. A file
/// gets a private data card only once its GeoKG concept is known, exactly like
/// the reference server; `set_concept` calls this again to create that card.
pub fn load_inventory(store: &Shared, id: &str) -> Result<(usize, usize), String> {
    let ws = find(store, id).ok_or_else(|| "unknown workspace".to_string())?;
    let node_id = ws
        .get("node")
        .and_then(|n| n.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if node_id.is_empty() {
        return Err("the workspace has no node".into());
    }
    let node = crate::node::find(&node_id).ok_or_else(|| format!("{node_id} is not connected"))?;
    let desc = crate::node::describe(&node)?;
    let geocards = desc.get("geocards").and_then(Value::as_array).cloned().unwrap_or_default();
    let skills = desc.get("skills").and_then(Value::as_array).cloned().unwrap_or_default();
    let has_profile = ws
        .get("node")
        .and_then(|n| n.get("skills"))
        .and_then(Value::as_array)
        .map(|list| list.iter().any(|s| s.as_str() == Some("ws.profile")))
        .unwrap_or(false);
    let mut profiles: Map<String, Value> = Map::new();
    if has_profile {
        let call = crate::node::execute_with_timeout(
            &node,
            json!({ "skill": "ws.profile", "params": {} }),
            60,
        );
        if call.ok {
            profiles = call_outputs(&call.result)
                .get("resources")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
        }
    }
    let concepts = ws.get("concepts").and_then(Value::as_object).cloned().unwrap_or_default();
    let mut resources: Vec<Value> = Vec::new();
    for card in geocards {
        if card.get("type").and_then(Value::as_str) != Some("data") {
            continue;
        }
        let Some(resource) = card.get("id").and_then(Value::as_str) else { continue };
        let Some(tool) = skills
            .iter()
            .find(|s| s.get("geocard_id").and_then(Value::as_str) == Some(resource))
            .and_then(|s| s.get("name").and_then(Value::as_str))
        else {
            continue;
        };
        let profile = profiles.get(resource);
        let path = workspace_path_of(&card);
        let adapter = if card.pointer("/x-geonexus/profile").and_then(Value::as_str) == Some("table/1")
            || path.as_deref().map(|p| p.to_lowercase().ends_with(".csv")).unwrap_or(false)
        {
            "csv"
        } else {
            "geojson"
        };
        let mut r = json!({
            "id": resource,
            "name": card.get("name").cloned().unwrap_or_else(|| json!(resource)),
            "path": path,
            "adapter": adapter,
            "kind": "vector",
            "tool": tool,
            "sha256": card.pointer("/x-geonexus/artifact_sha256").cloned().unwrap_or(Value::Null),
            "license": license_of(&card),
        });
        if let Some(pf) = profile {
            if let Some(problem) = pf.get("problem").and_then(Value::as_str) {
                r["problem"] = json!(problem);
            } else {
                if let Some(sha) = pf.get("sha256").and_then(Value::as_str) {
                    r["sha256"] = json!(sha);
                }
                for key in ["lon", "lat", "columns"] {
                    if let Some(value) = pf.get(key) {
                        r[key] = value.clone();
                    }
                }
                if let Some(features) = pf.get("features").and_then(Value::as_u64) {
                    if pf.get("bbox").and_then(Value::as_array).is_none()
                        || pf.get("geometry").and_then(Value::as_str).is_none()
                    {
                        r["problem"] = json!("no longitude/latitude coordinates (reproject the file to WGS84, EPSG:4326)");
                    } else {
                        r["kind"] = json!("vector");
                        r["features"] = json!(features);
                        r["bbox"] = pf.get("bbox").cloned().unwrap_or(Value::Null);
                        r["geometry"] = pf.get("geometry").cloned().unwrap_or(Value::Null);
                    }
                } else if let Some(rows) = pf.get("rows").and_then(Value::as_u64) {
                    r["kind"] = json!("table");
                    r["rows"] = json!(rows);
                }
            }
        } else {
            r["problem"] = json!("the connector could not describe this file (ws.profile)");
        }
        // The concept: the file's own note, then the owner's choice.
        let concept = card
            .get("knowledge_refs")
            .and_then(Value::as_array)
            .and_then(|list| list.iter().find_map(Value::as_str))
            .map(str::to_string)
            .or_else(|| concepts.get(resource).and_then(Value::as_str).map(str::to_string))
            .filter(|value| !value.trim().is_empty());
        if let Some(value) = concept {
            r["concept"] = json!(value);
        } else {
            let suggestions = suggest_concepts(store, &format!("{} {}", r.get("name").and_then(Value::as_str).unwrap_or(""), r.get("path").and_then(Value::as_str).unwrap_or("")));
            if !suggestions.is_empty() {
                r["suggest"] = json!(suggestions);
            }
        }
        resources.push(r);
    }
    let cards = sync_cards(store, &ws, &resources);
    Ok((resources.len(), cards))
}

/// Turn the inventory a connector reported into cards only its owner can see.
///
/// A file on someone's computer is a resource of the project while that person
/// lends it, and never a public card: `extensions.workspace.owner` is what
/// `can_see` reads, so another member searching the catalogue does not find it.
pub fn sync_cards(store: &Shared, ws: &Value, resources: &[Value]) -> usize {
    let ws_id = ws.get("id").and_then(Value::as_str).unwrap_or("");
    let owner = ws.get("ownerId").and_then(Value::as_str).unwrap_or("");
    let project_id = ws.get("projectId").and_then(Value::as_str).unwrap_or("");
    let node_id = ws
        .get("node")
        .and_then(|n| n.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("local");
    let mut written = 0;
    let mut state = store.lock();
    let owner_name = state
        .users
        .iter()
        .find(|u| u.id == owner)
        .map(|u| u.name.clone())
        .unwrap_or_else(|| owner.to_string());
    let mut updated_resources = resources.to_vec();
    let mut keep: std::collections::HashSet<String> = std::collections::HashSet::new();
    for resource in updated_resources.iter_mut() {
        let Some(rid) = resource.get("id").and_then(Value::as_str).map(str::to_string) else { continue };
        let concept = resource
            .get("concept")
            .and_then(Value::as_str)
            .filter(|c| !c.trim().is_empty());
        let usable = concept.is_some() && resource.get("problem").and_then(Value::as_str).is_none();
        if !usable {
            resource.as_object_mut().map(|o| o.remove("cardId"));
            continue;
        }
        let concept = concept.unwrap();
        let name = resource.get("name").and_then(Value::as_str).unwrap_or(&rid);
        let tool = resource
            .get("tool")
            .and_then(Value::as_str)
            .filter(|t| !t.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("resource.{rid}"));
        let card_id = format!("gc:data/ws-{}-{}", ws_id.trim_start_matches("ws_"), rid);
        let version = resource
            .get("sha256")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(|s| format!("1.0.0-{}", s.chars().take(8).collect::<String>()))
            .unwrap_or_else(|| "1.0.0".into());
        let kind = if resource.get("kind").and_then(Value::as_str) == Some("table") { "table" } else { "vector" };
        let geometry = resource.get("geometry").and_then(Value::as_str).unwrap_or("point");
        let path = resource.get("path").and_then(Value::as_str).unwrap_or(name);
        let what = if kind == "table" {
            format!("{} rows", resource.get("rows").and_then(Value::as_u64).unwrap_or(0))
        } else {
            format!("{} {geometry} features", resource.get("features").and_then(Value::as_u64).unwrap_or(0))
        };
        let mut coverage = json!({});
        if let Some(bbox) = resource.get("bbox").filter(|v| v.is_array()) {
            coverage["bbox"] = bbox.clone();
        }
        let output = if kind == "table" {
            json!({ "required": true, "name": "table", "kind": "table", "semantic": concept, "valueKind": "none" })
        } else {
            json!({
                "required": true, "name": "features", "kind": "vector", "geometry": geometry,
                "crs": "EPSG:4326", "semantic": concept,
                "valueKind": if geometry == "polygon" { "categorical" } else { "none" },
            })
        };
        let mut workspace_ref = json!({
            "id": ws_id, "owner": owner, "project": project_id, "node": node_id,
            "resource": rid, "tool": tool, "sha256": resource.get("sha256").cloned().unwrap_or(Value::Null),
            "path": resource.get("path").cloned().unwrap_or(Value::Null),
            "adapter": resource.get("adapter").cloned().unwrap_or(Value::Null),
            "kind": kind,
        });
        for key in ["lon", "lat"] {
            if let Some(value) = resource.get(key).filter(|v| !v.is_null()) {
                workspace_ref[key] = value.clone();
            }
        }
        let card = json!({
            "id": card_id,
            "version": version,
            "type": "data",
            "source": "local",
            "status": "draft",
            "level": 1,
            "evaluation": { "ratings": 0, "runs": 0 },
            "discoverable": {
                "name": { "en": format!("{name} (my workspace)"), "zh-CN": format!("{name}（我的工作区）") },
                "summary": {
                    "en": format!("{path} in {owner_name}'s local workspace: {what}. Private: only {owner_name} sees and runs it."),
                    "zh-CN": format!("{owner_name} 的本地工作区中的 {path}：{what}。私有：仅 {owner_name} 可见、可运行。"),
                },
                "topics": ["workspace"],
                "concepts": [concept],
                "keywords": ["workspace", "local", "工作区"],
                "coverage": coverage,
                "provider": { "id": owner, "name": owner_name, "node": node_id },
                "license": resource.get("license").and_then(Value::as_str).unwrap_or("Private (not stated)"),
            },
            "invocable": {
                "binding": { "protocol": "geomcp", "uri": format!("geomcp://{node_id}/{tool}") },
                "auth": "private",
                "inputs": [],
                "params": [],
                "outputs": [output],
            },
            "composable": {
                "outputSemantics": concept,
                "crsBehavior": "preserve",
                "preconditions": [],
                "postconditions": [],
            },
            "verifiable": {
                "applicability": { "en": "As described by the owner; private, not reviewed", "zh-CN": "按所有者描述；私有，未经审核" },
                "qualityCriteria": [],
                "referenceCases": [],
                "reports": [],
            },
            "extensions": { "workspace": workspace_ref },
        });
        match state
            .user_cards
            .iter()
            .position(|c| c.get("id").and_then(Value::as_str) == Some(card_id.as_str()))
        {
            Some(index) => state.user_cards[index] = card,
            None => state.user_cards.push(card),
        }
        state.ownership.insert(card_id.clone(), gh_store::Ownership {
            user_id: owner.to_string(),
            project_id: project_id.to_string(),
        });
        keep.insert(card_id.clone());
        if let Some(obj) = resource.as_object_mut() {
            obj.insert("cardId".into(), json!(card_id));
        }
        written += 1;
    }
    // A file that lost its concept (or was removed) loses its card too.
    let before = state.user_cards.len();
    state.user_cards.retain(|card| {
        card.pointer("/extensions/workspace/id").and_then(Value::as_str) != Some(ws_id)
            || card.get("id").and_then(Value::as_str).map(|id| keep.contains(id)).unwrap_or(false)
    });
    if state.user_cards.len() != before {
        for id in state.ownership.keys().cloned().collect::<Vec<_>>() {
            if !state.user_cards.iter().any(|c| c.get("id").and_then(Value::as_str) == Some(id.as_str())) {
                state.ownership.remove(&id);
            }
        }
    }
    if let Some(list) = state.extra.get_mut("workspaces").and_then(Value::as_array_mut) {
        for entry in list.iter_mut() {
            if entry.get("id").and_then(Value::as_str) == Some(ws_id) {
                entry["resources"] = Value::Array(updated_resources);
                break;
            }
        }
    }
    let _ = store.save(&state);
    written
}

pub fn remove(store: &Shared, id: &str) -> Result<(), ApiError> {
    // A removed workspace must not leave its computer callable.
    if let Some(ws) = find(store, id) {
        if let Some(node_id) = ws.get("node").and_then(|n| n.get("id")).and_then(Value::as_str) {
            crate::node::unregister_dynamic(node_id);
        }
    }
    forget_key(id);
    let mut state = store.lock();
    let list = workspaces(&mut state);
    let before = list.len();
    list.retain(|w| w.get("id").and_then(Value::as_str) != Some(id));
    if list.len() == before {
        return Err(ApiError::not_found("unknown workspace"));
    }
    for project in state.projects.iter_mut() {
        if project.workspace_id.as_deref() == Some(id) {
            project.workspace_id = None;
        }
    }
    store.save(&state)?;
    Ok(())
}

pub fn set_main(store: &Shared, id: &str) -> Result<(), ApiError> {
    let ws = find(store, id).ok_or_else(|| ApiError::not_found("unknown workspace"))?;
    let project_id = ws.get("projectId").and_then(Value::as_str).unwrap_or("").to_string();
    let mut state = store.lock();
    let project = state
        .projects
        .iter_mut()
        .find(|p| p.id == project_id)
        .ok_or_else(|| ApiError::not_found("unknown project"))?;
    project.workspace_id = Some(id.to_string());
    store.save(&state)?;
    Ok(())
}

pub fn set_lend(store: &Shared, id: &str, hours: f64) -> Result<Value, ApiError> {
    let until_ms = now_ms() + (hours.max(0.0) * 3_600_000.0) as i64;
    let until = iso_from_ms(until_ms);
    update(store, id, |map| {
        if hours <= 0.0 {
            map.remove("lend");
        } else {
            map.insert("lend".into(), json!({ "until": until, "at": now() }));
        }
    })
}

/// What the connector is told about its files: open/ask/stay for every
/// resource. A file the owner never touched stays on its computer.
pub fn node_policy(ws: &Value) -> Value {
    let movement = ws.get("movement").and_then(Value::as_object).cloned().unwrap_or_default();
    let mut map = Map::new();
    for resource in ws.get("resources").and_then(Value::as_array).into_iter().flatten() {
        if let Some(id) = resource.get("id").and_then(Value::as_str) {
            map.insert(
                id.to_string(),
                json!(movement.get(id).and_then(Value::as_str).unwrap_or("stay")),
            );
        }
    }
    Value::Object(map)
}

pub fn set_movement(store: &Shared, id: &str, resource: &str, policy: &str) -> Result<Value, ApiError> {
    if !matches!(policy, "open" | "ask" | "stay") {
        return Err(ApiError::bad_request("policy must be one of open, ask, stay"));
    }
    update(store, id, |map| {
        let mut movement = map
            .get("movement")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        movement.insert(resource.to_string(), json!(policy));
        map.insert("movement".into(), Value::Object(movement));
    })
}

pub fn set_concept(store: &Shared, id: &str, resource: &str, concept: Option<&str>) -> Result<Value, ApiError> {
    update(store, id, |map| {
        let mut concepts = map
            .get("concepts")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        match concept.filter(|c| !c.trim().is_empty()) {
            Some(value) => {
                concepts.insert(resource.to_string(), json!(value));
            }
            None => {
                concepts.remove(resource);
            }
        }
        map.insert("concepts".into(), Value::Object(concepts));
    })
}

/// The workspaces of a project that a viewer may see: the project's main one, their
/// own, and any lent by someone else.
pub fn visible_for(store: &Shared, project: &gh_core::Project, viewer: &User) -> Vec<Value> {
    let state = store.lock();
    let main = project.workspace_id.clone();
    let list = state
        .extra
        .get("workspaces")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    drop(state);
    list.into_iter()
        .filter(|w| w.get("projectId").and_then(Value::as_str) == Some(project.id.as_str()))
        .filter(|w| {
            w.get("id").and_then(Value::as_str) == main.as_deref()
                || w.get("ownerId").and_then(Value::as_str) == Some(viewer.id.as_str())
                || lend_active(w)
        })
        .map(|w| public(store, &w, viewer, main.as_deref()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_slug_is_safe_for_a_shell_command() {
        assert_eq!(slug("My Project!"), "my-project");
        assert_eq!(slug("武汉 城市"), "workspace", "a name with no ascii letters falls back");
    }

    #[test]
    fn a_token_is_hashed_not_stored() {
        let token = format!("ghw_{}", base64url(b"0123456789abcdef0123456789abcdef"));
        let digest = hash(&token);
        assert_eq!(digest.len(), 64);
        assert_ne!(digest, token);
    }
}