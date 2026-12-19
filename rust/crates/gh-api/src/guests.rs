//! Guest nodes: a node that belongs to nobody here takes part in one project
//! for a limited time — its cards are visible to that project's members, and to
//! nobody else. Nothing about it is installed into the platform's own catalogue.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

use gh_core::{Project, ProjectRole, User};
use serde_json::{json, Value};

use crate::error::ApiError;
use crate::node::Node;
use crate::store::Shared;

pub const HOURS: [u64; 4] = [1, 8, 24, 168];

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn parse_iso(text: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|at| at.timestamp_millis())
}

fn iso_from_ms(ms: i64) -> String {
    lets_iso(ms)
}

fn lets_iso(ms: i64) -> String {
    chrono::DateTime::from_timestamp(ms / 1000, 0)
        .map(|at| at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_else(gh_core::now_iso)
}

fn secrets_dir() -> PathBuf {
    std::env::var("GH_SECRETS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            let home = std::env::var("HOME").unwrap_or_default();
            PathBuf::from(format!("{home}/.config/geoharness"))
        })
}

fn keys_path() -> PathBuf {
    secrets_dir().join("guest-node-keys.json")
}

fn read_keys() -> HashMap<String, String> {
    std::fs::read(keys_path())
        .ok()
        .and_then(|bytes| serde_json::from_slice::<HashMap<String, String>>(&bytes).ok())
        .unwrap_or_default()
}

/// Writes the guest-node key map with owner-only access. Keys never enter the
/// store; they live beside the LLM key files, as in the TypeScript server.
fn write_keys(keys: &HashMap<String, String>) -> Result<(), ApiError> {
    let dir = secrets_dir();
    std::fs::create_dir_all(&dir).map_err(|e| ApiError::new(500, format!("guest keys directory: {e}")))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    let path = keys_path();
    let bytes = serde_json::to_vec(keys).unwrap_or_else(|_| b"{}".to_vec());
    std::fs::write(&path, bytes).map_err(|e| ApiError::new(500, format!("guest key file: {e}")))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

static KEYS_LOCK: Mutex<()> = Mutex::new(());

fn remember_key(id: &str, key: Option<&str>) -> Result<(), ApiError> {
    let _guard = KEYS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut keys = read_keys();
    let changed = match key {
        Some(key) if !key.is_empty() => {
            let changed = keys.get(id).map(String::as_str) != Some(key);
            keys.insert(id.to_string(), key.to_string());
            changed
        }
        _ => keys.remove(id).is_some(),
    };
    if changed || (key.is_some() && !keys_path().exists()) {
        write_keys(&keys)?;
    }
    Ok(())
}

fn forget_key(id: &str) {
    let _guard = KEYS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut keys = read_keys();
    if keys.remove(id).is_some() {
        let _ = write_keys(&keys);
    }
}

fn guests(store: &Shared) -> Vec<Value> {
    store
        .lock()
        .extra
        .get("guests")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn user_name(store: &Shared, id: &str) -> String {
    let state = store.lock();
    state
        .users
        .iter()
        .find(|u| u.id == id)
        .map(|u| u.name.clone())
        .unwrap_or_else(|| "—".into())
}

/// What the page sees. The key never comes back, only whether there is one.
pub fn public(store: &Shared, guest: &Value, viewer: &User) -> Value {
    let project_id = guest.get("projectId").and_then(Value::as_str).unwrap_or("");
    let project = {
        let state = store.lock();
        state.projects.iter().find(|p| p.id == project_id).cloned()
    };
    let owner = project
        .as_ref()
        .map(|p| {
            p.members
                .iter()
                .any(|m| m.user_id == viewer.id && m.role == ProjectRole::Owner)
        })
        .unwrap_or(false);
    let may_remove = guest.get("by").and_then(Value::as_str) == Some(viewer.id.as_str())
        || viewer.role == gh_core::Role::Admin
        || owner;
    json!({
        "id": guest.get("id"),
        "endpoint": guest.get("url"),
        "by": user_name(store, guest.get("by").and_then(Value::as_str).unwrap_or("")),
        "at": guest.get("at"),
        "until": guest.get("until"),
        "cards": guest.get("cards"),
        "data": guest.get("data"),
        "operators": guest.get("operators"),
        "rejected": guest.get("rejected").and_then(Value::as_array).map(Vec::len),
        "checks": guest.get("checks"),
        "online": guest.get("ok"),
        "lastSeen": guest.get("lastSeen"),
        "keyed": guest.get("keyed"),
        "mayRemove": may_remove,
    })
}

/// What a node answers when asked whether it keeps the protocol. Nothing is
/// admitted here: `join` runs this and then decides.
pub fn check(url: &str, key: Option<&str>) -> Value {
    let node = Node {
        id: "guest-probe".into(),
        url: url.trim_end_matches('/').to_string(),
        label: "guest".into(),
        key: key.map(str::to_string),
    };
    let mut checks: Vec<Value> = Vec::new();
    let health = crate::node::health(&node);
    let (ok_health, node_id, detail) = match &health {
        Ok(value) => (
            true,
            value.get("node").and_then(Value::as_str).map(str::to_string),
            value.get("status").and_then(Value::as_str).unwrap_or("?").to_string(),
        ),
        Err(error) => (false, None, error.chars().take(160).collect()),
    };
    checks.push(json!({ "name": "health", "ok": ok_health, "required": true, "detail": detail }));
    let mut cards: Vec<Value> = Vec::new();
    if ok_health {
        match crate::node::describe(&node) {
            Ok(described) => {
                cards = described
                    .get("geocards")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                checks.push(json!({
                    "name": "describe", "ok": true, "required": true,
                    "detail": format!("{} cards", cards.len())
                }));
                // The node names itself; a health answer without one is not a node
                // this platform can address.
                if node_id.is_none() {
                    let named = described.get("node").and_then(Value::as_str).map(str::to_string);
                    if named.is_some() {
                        checks.push(json!({
                            "name": "identity", "ok": true, "required": true, "detail": "named by describe"
                        }));
                    }
                }
            }
            Err(error) => checks.push(json!({
                "name": "describe", "ok": false, "required": true,
                "detail": error.chars().take(160).collect::<String>()
            })),
        }
    }
    let ok = checks
        .iter()
        .all(|c| c.get("ok").and_then(Value::as_bool) != Some(false) || c.get("required").and_then(Value::as_bool) != Some(true));
    let data = cards
        .iter()
        .filter(|c| c.get("type").and_then(Value::as_str) == Some("data"))
        .count();
    json!({
        "node": node_id,
        "ok": ok,
        "checks": checks,
        "cards": cards.len(),
        "data": data,
        "operators": cards.len() - data,
        "rejected": [],
    })
}

/// A guest id must be a usable node id and must not be one of ours.
fn taken(_store: &Shared, id: &str, url: &str) -> Result<(), ApiError> {
    if id.is_empty()
        || id.len() > 63
        || !id.chars().next().map(|c| c.is_ascii_alphanumeric()).unwrap_or(false)
        || !id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
    {
        return Err(ApiError::bad_request(format!("\"{id}\" is not a usable node id (letters, digits, . _ -)")));
    }
    if id == "geoharness" || id.starts_with("local-") {
        return Err(ApiError::new(409, format!("{id} is the id of a GeoHarness node or of somebody's computer")));
    }
    for peer in crate::node::configured() {
        if peer.id == id && peer.url.trim_end_matches('/') != url.trim_end_matches('/') {
            return Err(ApiError::new(409, format!("{id} is a peer of this platform at another address")));
        }
        if peer.id == id {
            return Err(ApiError::new(409, format!("{id} is already a peer of this platform; its cards are in every project")));
        }
    }
    Ok(())
}

/// `POST /api/guests`: admit a node into one project for a number of hours.
pub fn join(
    store: &Shared,
    user: &User,
    project: &Project,
    url: &str,
    key: Option<&str>,
    hours: u64,
) -> Result<Value, ApiError> {
    let checked = check(url, key);
    let Some(node_id) = checked.get("node").and_then(Value::as_str).map(str::to_string) else {
        return Err(ApiError::new(
            422,
            "the node does not keep the protocol: it did not name itself",
        ));
    };
    if checked.get("ok").and_then(Value::as_bool) != Some(true) {
        let detail = checked
            .get("checks")
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .filter(|c| c.get("ok").and_then(Value::as_bool) == Some(false))
                    .filter_map(|c| c.get("detail").and_then(Value::as_str).map(str::to_string))
                    .collect::<Vec<_>>()
                    .join("; ")
            })
            .unwrap_or_default();
        return Err(ApiError::new(422, format!("the node does not keep the protocol: {detail}")));
    }
    taken(store, &node_id, url)?;
    let until_ms = now_ms() + (hours as i64) * 3_600_000;
    let until = iso_from_ms(until_ms);
    // One node cannot be lent to two projects at once.
    if let Some(other) = guests(store).iter().find(|g| {
        g.get("id").and_then(Value::as_str) == Some(node_id.as_str())
            && g.get("projectId").and_then(Value::as_str) != Some(project.id.as_str())
            && g.get("until").and_then(Value::as_str).and_then(parse_iso).map(|t| t > now_ms()).unwrap_or(false)
    }) {
        return Err(ApiError::new(
            409,
            format!("{node_id} is taking part in another project until {}", until_of(other)),
        ));
    }
    let now = gh_core::now_iso();
    let guest = json!({
        "id": node_id,
        "url": url.trim_end_matches('/'),
        "projectId": project.id,
        "by": user.id,
        "at": now,
        "until": until,
        "cards": checked.get("cards").cloned().unwrap_or(json!(0)),
        "data": checked.get("data").cloned().unwrap_or(json!(0)),
        "operators": checked.get("operators").cloned().unwrap_or(json!(0)),
        "rejected": checked.get("rejected").cloned().unwrap_or(json!([])),
        "skills": [],
        "checks": checked.get("checks").cloned().unwrap_or(json!([])),
        "lastSeen": now,
        "ok": true,
        "keyed": key.is_some(),
    });
    remember_key(&node_id, key)?;
    // Register the node and read its cards, then mark them as the guest's own:
    // visible to this project's members, and only to them.
    crate::node::register_dynamic(Node {
        id: node_id.clone(),
        url: url.trim_end_matches('/').to_string(),
        label: format!("guest {node_id}"),
        key: key.map(str::to_string),
    });
    let node = crate::node::Node {
        id: node_id.clone(),
        url: url.trim_end_matches('/').to_string(),
        label: format!("guest {node_id}"),
        key: key.map(str::to_string),
    };
    let _ = crate::node::import_catalog(store, &node);
    {
        let mut state = store.lock();
        let prefix = format!("geomcp://{node_id}/");
        let tag_cards = |cards: &mut Vec<Value>| {
            for card in cards.iter_mut() {
                let bound = card
                    .pointer("/invocable/binding/uri")
                    .and_then(Value::as_str)
                    .map(|uri| uri.starts_with(&prefix))
                    .unwrap_or(false);
                if bound {
                    if card.get("extensions").map(Value::is_object) != Some(true) {
                        card["extensions"] = json!({});
                    }
                    if let Some(map) = card.get_mut("extensions").and_then(Value::as_object_mut) {
                        map.insert(
                            "guest".into(),
                            json!({ "project": project.id, "until": until, "by": user.id }),
                        );
                    }
                }
            }
        };
        tag_cards(&mut state.cards);
        tag_cards(&mut state.user_cards);
        let list = state
            .extra
            .entry("guests".to_string())
            .or_insert_with(|| json!([]));
        if let Some(array) = list.as_array_mut() {
            array.retain(|g| g.get("id").and_then(Value::as_str) != Some(node_id.as_str()));
            array.push(guest.clone());
        }
        store.save(&state)?;
    }
    Ok(public(store, &guest, user))
}

fn until_of(guest: &Value) -> String {
    guest
        .get("until")
        .and_then(Value::as_str)
        .map(|s| s.chars().take(16).collect::<String>().replace('T', " "))
        .unwrap_or_else(|| "?".into())
}

/// `GET /api/guests`: the nodes taking part in this project right now.
pub fn list(store: &Shared, project: &Project, viewer: &User) -> Value {
    let now = now_ms();
    let guests: Vec<Value> = guests(store)
        .into_iter()
        .filter(|g| g.get("projectId").and_then(Value::as_str) == Some(project.id.as_str()))
        .filter(|g| g.get("until").and_then(Value::as_str).and_then(parse_iso).map(|t| t > now).unwrap_or(false))
        .map(|g| public(store, &g, viewer))
        .collect();
    json!({ "guests": guests, "hours": HOURS })
}

/// `PUT /api/guests/{id}`: extend the stay.
pub fn extend(store: &Shared, id: &str, hours: u64) -> Result<Value, ApiError> {
    let until = iso_from_ms(now_ms() + (hours as i64) * 3_600_000);
    let mut state = store.lock();
    let list = state
        .extra
        .entry("guests".to_string())
        .or_insert_with(|| json!([]));
    let Some(array) = list.as_array_mut() else {
        return Err(ApiError::not_found("unknown guest node"));
    };
    let Some(guest) = array.iter_mut().find(|g| g.get("id").and_then(Value::as_str) == Some(id)) else {
        return Err(ApiError::not_found("unknown guest node"));
    };
    guest["until"] = json!(until);
    let updated = guest.clone();
    for card in state.cards.iter_mut() {
        if let Some(tag) = card.pointer_mut("/extensions/guest") {
            if tag.get("by").is_some() && tag.get("until").is_some() {
                tag["until"] = json!(until);
            }
        }
    }
    for card in state.user_cards.iter_mut() {
        if let Some(tag) = card.pointer_mut("/extensions/guest") {
            if tag.get("by").is_some() && tag.get("until").is_some() {
                tag["until"] = json!(until);
            }
        }
    }
    store.save(&state)?;
    drop(state);
    Ok(updated)
}

/// `DELETE /api/guests/{id}`: the node leaves the project.
pub fn leave(store: &Shared, id: &str) -> Result<bool, ApiError> {
    let exists = guests(store).iter().any(|g| g.get("id").and_then(Value::as_str) == Some(id));
    if !exists {
        return Ok(false);
    }
    crate::node::unregister_dynamic(id);
    forget_key(id);
    {
        let mut state = store.lock();
        state.cards.retain(|card| {
            card.pointer("/extensions/guest").is_none()
                || !card
                    .pointer("/invocable/binding/uri")
                    .and_then(Value::as_str)
                    .map(|uri| uri.starts_with(&format!("geomcp://{id}/")))
                    .unwrap_or(false)
        });
        state.user_cards.retain(|card| {
            card.pointer("/extensions/guest").is_none()
                || !card
                    .pointer("/invocable/binding/uri")
                    .and_then(Value::as_str)
                    .map(|uri| uri.starts_with(&format!("geomcp://{id}/")))
                    .unwrap_or(false)
        });
        if let Some(list) = state.extra.get_mut("guests").and_then(Value::as_array_mut) {
            list.retain(|g| g.get("id").and_then(Value::as_str) != Some(id));
        }
        store.save(&state)?;
    }
    Ok(true)
}

/// The guest a project is lent right now, by node id.
pub fn active_for(store: &Shared, node_id: &str) -> Option<Value> {
    guests(store).into_iter().find(|g| {
        g.get("id").and_then(Value::as_str) == Some(node_id)
            && g.get("until").and_then(Value::as_str).and_then(parse_iso).map(|t| t > now_ms()).unwrap_or(false)
    })
}

/// Re-admit active guests after a restart: register each node again with its
/// saved key, and remove stays that have expired. Cards and the guest record are
/// already in the store, so no network call is needed to make them usable.
pub fn restore(store: &Shared) -> Value {
    let keys = read_keys();
    let now = now_ms();
    let mut restored = 0usize;
    let mut expired = 0usize;
    for guest in guests(store) {
        let Some(id) = guest.get("id").and_then(Value::as_str).map(str::to_string) else { continue };
        let active = guest
            .get("until")
            .and_then(Value::as_str)
            .and_then(parse_iso)
            .map(|until| until > now)
            .unwrap_or(false);
        if !active {
            if leave(store, &id).unwrap_or(false) {
                expired += 1;
            }
            continue;
        }
        let Some(url) = guest.get("url").and_then(Value::as_str) else { continue };
        let key = keys.get(&id).cloned();
        crate::node::register_dynamic(Node {
            id: id.clone(),
            url: url.trim_end_matches('/').to_string(),
            label: format!("guest {id}"),
            key,
        });
        restored += 1;
    }
    json!({ "restored": restored, "expired": expired })
}
