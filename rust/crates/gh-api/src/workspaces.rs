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
//! open/ask/stay file policies, heartbeat the lease, keep the connector in the
//! dynamic node registry, and queue the outbox the connector pulls. Not ported
//! yet: loading the folder's inventory/cards from the node's `geo.describe` and
//! `ws.profile`, reading its files through the connector's resource tool, and
//! persisting the per-workspace node key across a restart. Local movement works
//! where workspace cards/resources are supplied another way.

use gh_core::User;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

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
    let update = update(store, id, |map| {
        let mut node = map
            .get("node")
            .cloned()
            .unwrap_or_else(|| json!({}));
        if let Some(endpoint) = body.get("endpoint").and_then(Value::as_str) {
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
    if let Some(endpoint) = body.get("endpoint").and_then(Value::as_str) {
        let node_id = update
            .get("node")
            .and_then(|n| n.get("id"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if !node_id.is_empty() && !endpoint.trim().is_empty() {
            crate::node::register_dynamic(crate::node::Node {
                id: node_id.clone(),
                url: endpoint.trim().trim_end_matches('/').to_string(),
                label: format!("workspace {}", id),
                key: body
                    .get("key")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .filter(|k| !k.trim().is_empty()),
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
        "policy": updated.get("movement").cloned().unwrap_or(json!({})),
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

/// Turn the inventory a connector reported into cards only its owner can see.
///
/// A file on someone's computer is a resource of the project while that person
/// lends it, and never a public card: `extensions.workspace.owner` is what
/// `can_see` reads, so another member searching the catalogue does not find it.
pub fn sync_cards(store: &Shared, ws: &Value, resources: &[Value]) -> usize {
    let ws_id = ws.get("id").and_then(Value::as_str).unwrap_or("");
    let owner = ws.get("ownerId").and_then(Value::as_str).unwrap_or("");
    let node_id = ws
        .get("node")
        .and_then(|n| n.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("local");
    let mut written = 0;
    let mut state = store.lock();
    for resource in resources {
        let Some(rid) = resource.get("id").and_then(Value::as_str) else { continue };
        let name = resource.get("name").and_then(Value::as_str).unwrap_or(rid);
        let card_id = format!("gc:data/ws-{}-{rid}", ws_id.replace("ws_", ""));
        let concept = resource
            .get("concept")
            .and_then(Value::as_str)
            .unwrap_or("data.vector");
        let mut coverage = json!({});
        if let Some(bbox) = resource.get("bbox") {
            coverage["bbox"] = bbox.clone();
        }
        let card = json!({
            "id": card_id,
            "version": "1.0.0",
            "type": "data",
            "source": "local",
            "status": "public",
            "level": 2,
            "composable": true,
            "discoverable": {
                "name": { "en": name, "zh-CN": name },
                "summary": {
                    "en": format!("A file on the owner's computer ({})", resource.get("kind").and_then(Value::as_str).unwrap_or("file")),
                    "zh-CN": format!("属主电脑上的一份文件（{}）", resource.get("kind").and_then(Value::as_str).unwrap_or("file")),
                },
                "provider": { "id": owner, "name": "local workspace", "node": node_id },
                "topics": ["local"],
                "concepts": [concept],
                "keywords": ["workspace", "local"],
                "coverage": coverage,
            },
            "invocable": {
                // A GeoMCP binding like any other: the executor needs no special
                // case, and the connector serves `ws.read`.
                "binding": {
                    "protocol": "geomcp",
                    "uri": format!("geomcp://{}/layer.get", node_id),
                },
                "auth": "private",
                "inputs": [],
                "outputs": [{ "name": "data", "kind": resource.get("kind").cloned().unwrap_or(json!("vector")), "semantic": concept }],
                "params": [{ "name": "resource", "type": "string", "required": false, "default": rid }],
            },
            "extensions": {
                "workspace": { "id": ws_id, "owner": owner, "resource": rid },
                "coverage": { "sha256": resource.get("sha256") },
            },
            "evaluation": { "runs": 0 },
        });
        match state
            .user_cards
            .iter()
            .position(|c| c.get("id").and_then(Value::as_str) == Some(card_id.as_str()))
        {
            Some(index) => state.user_cards[index] = card,
            None => state.user_cards.push(card),
        }
        state.ownership.entry(card_id.clone()).or_insert(gh_store::Ownership {
            user_id: owner.to_string(),
            project_id: ws.get("projectId").and_then(Value::as_str).unwrap_or("").to_string(),
        });
        // The resource learns which card stands for it, so the page can say a
        // file is usable rather than "not available yet".
        if let Some(list) = state
            .extra
            .get_mut("workspaces")
            .and_then(Value::as_array_mut)
        {
            for entry in list.iter_mut() {
                if entry.get("id").and_then(Value::as_str) != Some(ws_id) {
                    continue;
                }
                if let Some(resources) = entry.get_mut("resources").and_then(Value::as_array_mut) {
                    for r in resources.iter_mut() {
                        if r.get("id").and_then(Value::as_str) == Some(rid) {
                            r["cardId"] = json!(card_id);
                            r["concept"] = json!(concept);
                        }
                    }
                }
            }
        }
        written += 1;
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