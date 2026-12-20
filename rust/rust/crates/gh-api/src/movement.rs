//! Where a plan's steps would run, and what would have to move for that — without
//! running anything.
//!
//! The rule is the card's movement policy: `open` data may be copied, `ask` needs
//! its owner's approval, `stay` never leaves the node that holds it. A step runs
//! on its operator's node, or on a node that holds a restricted input and can run
//! that operator; whatever cannot be there is a need, not a silent failure.

use serde_json::{json, Map, Value};

use crate::store::Shared;

const HUB: &str = "geoharness";

fn policy_rank(policy: &str) -> i32 {
    match policy {
        "open" => 0,
        "ask" => 1,
        "stay" => 2,
        _ => 0,
    }
}

fn card_of(store: &Shared, id: &str) -> Option<Value> {
    let state = store.lock();
    state
        .cards
        .iter()
        .chain(state.user_cards.iter())
        .find(|c| c.get("id").and_then(Value::as_str) == Some(id))
        .cloned()
}

fn card_name(store: &Shared, id: &str) -> String {
    card_of(store, id)
        .and_then(|c| c.pointer("/discoverable/name/en").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_else(|| id.to_string())
}

/// The node a card's data lives on: its binding's node, or GeoHarness itself for
/// uploads and published results.
fn home_of(card: &Value) -> String {
    if let Some(uri) = card.pointer("/invocable/binding/uri").and_then(Value::as_str) {
        if let Some(rest) = uri.strip_prefix("geomcp://") {
            if let Some((node, _)) = rest.split_once('/') {
                return node.to_string();
            }
        }
    }
    HUB.to_string()
}

fn target_of(card: &Value) -> (String, String) {
    if let Some(uri) = card.pointer("/invocable/binding/uri").and_then(Value::as_str) {
        if let Some(rest) = uri.strip_prefix("geomcp://") {
            if let Some((node, skill)) = rest.split_once('/') {
                return (node.to_string(), skill.split('@').next().unwrap_or(skill).to_string());
            }
        }
    }
    (HUB.to_string(), String::new())
}

fn is_local_node(node: &str) -> bool {
    node.starts_with("local-")
}

fn domains(store: &Shared) -> (Vec<String>, Vec<String>) {
    let state = store.lock();
    let mut private: Vec<String> = Vec::new();
    let mut peers: Vec<String> = Vec::new();
    for ws in state.extra.get("workspaces").and_then(Value::as_array).into_iter().flatten() {
        if let Some(node) = ws.get("node").and_then(|n| n.get("id")).and_then(Value::as_str) {
            private.push(node.to_string());
        }
    }
    for guest in state.extra.get("guests").and_then(Value::as_array).into_iter().flatten() {
        if let Some(id) = guest.get("id").and_then(Value::as_str) {
            peers.push(id.to_string());
        }
    }
    (private, peers)
}

fn domain_of(store: &Shared, node: &str) -> String {
    if is_local_node(node) {
        return format!("local:{node}");
    }
    let (private, peers) = domains(store);
    if private.iter().any(|n| n == node)
        || peers.iter().any(|n| n == node)
        || crate::node::configured().iter().any(|n| n.id == node)
    {
        return format!("peer:{node}");
    }
    "platform".to_string()
}

/// Does that node carry the operator (a lock's computer says which skills it has)?
fn can_run(store: &Shared, node: &str, skill: &str) -> bool {
    if !is_local_node(node) {
        return false;
    }
    let state = store.lock();
    let Some(ws) = state
        .extra
        .get("workspaces")
        .and_then(Value::as_array)
        .and_then(|list| {
            list.iter().find(|w| w.get("node").and_then(|n| n.get("id")).and_then(Value::as_str) == Some(node))
        })
    else {
        return false;
    };
    let online = ws
        .get("node")
        .and_then(|n| n.get("lastSeen"))
        .and_then(Value::as_str)
        .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
        .map(|at| {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            now - at.timestamp_millis() < 90_000
        })
        .unwrap_or(false);
    online
        && ws
            .get("node")
            .and_then(|n| n.get("skills"))
            .and_then(Value::as_array)
            .map(|skills| skills.iter().any(|s| s.as_str() == Some(skill)))
            .unwrap_or(false)
}

/// A card's movement policy (`open` by default) and its owner.
pub fn policy_of(store: &Shared, card: &Value) -> (String, Option<String>) {
    let state = store.lock();
    if card.get("type").and_then(Value::as_str) != Some("data") {
        return ("open".into(), None);
    }
    // A workspace file's policy lives on its workspace, not on a card by card map.
    if let Some(ws_ref) = card.pointer("/extensions/workspace") {
        let ws_id = ws_ref.get("id").and_then(Value::as_str).unwrap_or("");
        let resource = ws_ref.get("resource").and_then(Value::as_str).unwrap_or("");
        if let Some(ws) = state.extra.get("workspaces").and_then(Value::as_array).and_then(|l| l.iter().find(|w| w.get("id").and_then(Value::as_str) == Some(ws_id))) {
            let policy = ws
                .get("movement")
                .and_then(|m| m.get(resource))
                .and_then(Value::as_str)
                .unwrap_or("stay")
                .to_string();
            let owner = ws.get("ownerId").and_then(Value::as_str).map(str::to_string);
            return (policy, owner);
        }
        return ("stay".into(), ws_ref.get("owner").and_then(Value::as_str).map(str::to_string));
    }
    let id = card.get("id").and_then(Value::as_str).unwrap_or("");
    let policy = state
        .extra
        .get("movement")
        .and_then(Value::as_object)
        .and_then(|m| m.get(id))
        .and_then(Value::as_str)
        .unwrap_or("open")
        .to_string();
    let owner = state.ownership.get(id).map(|o| o.user_id.clone());
    (policy, owner)
}

fn live(grant: &Value) -> bool {
    grant.get("revokedAt").is_none()
        && (grant.get("scope").and_then(Value::as_str) != Some("once")
            || grant.get("uses").and_then(Value::as_array).map(|u| u.is_empty()).unwrap_or(true))
}

fn live_grant(store: &Shared, card_id: &str, to: &str, project_id: Option<&str>) -> Option<Value> {
    let state = store.lock();
    state
        .extra
        .get("grants")
        .and_then(Value::as_array)
        .and_then(|list| {
            list.iter()
                .find(|g| {
                    live(g)
                        && g.get("cardId").and_then(Value::as_str) == Some(card_id)
                        && matches!(g.get("to").and_then(Value::as_str), Some(t) if t == to || t == "*")
                        && (g.get("scope").and_then(Value::as_str) != Some("project")
                            || (g.get("projectId").and_then(Value::as_str) == project_id && project_id.is_some()))
                })
                .cloned()
        })
}

#[derive(Clone)]
struct Bound {
    home: String,
    policy: String,
    sources: Vec<String>,
}

struct Restricted {
    port: String,
    what: String,
    card_id: Option<String>,
    bound: Bound,
}

fn bound_state(bound: &Bound) -> Value {
    json!({ "home": bound.home, "policy": bound.policy, "sources": bound.sources })
}

/// `POST /api/movement/check`: where every step would run and what would move.
pub fn check(store: &Shared, plan: &Value, project_id: Option<&str>, user: &gh_core::User) -> Value {
    check_with_state(store, plan, project_id, user).0
}

/// The placement view plus the internal mover state (one entry per step) that a
/// runtime alternative step needs to be placed against the same run.
pub fn check_with_state(
    store: &Shared,
    plan: &Value,
    project_id: Option<&str>,
    user: &gh_core::User,
) -> (Value, Value) {
    check_inner(store, plan, project_id, Some(user), None, None)
}

/// Place a step created at run time (another source for a failed step) from the
/// state left by the run's preflight. The prior steps' nodes, restricted
/// outputs and summaries are kept; only this new step is placed.
pub fn check_extra(
    store: &Shared,
    step: &Value,
    consumers: usize,
    project_id: Option<&str>,
    prior_state: &Value,
) -> Value {
    let plan = json!({ "steps": [step] });
    check_inner(store, &plan, project_id, None, Some(prior_state), Some(consumers)).0
}

fn check_inner(
    store: &Shared,
    plan: &Value,
    project_id: Option<&str>,
    user: Option<&gh_core::User>,
    initial_state: Option<&Value>,
    consumers_override: Option<usize>,
) -> (Value, Value) {
    let steps: Vec<Value> = plan.get("steps").and_then(Value::as_array).cloned().unwrap_or_default();
    let ordered = crate::executor::order(&steps).unwrap_or_else(|_| {
        steps
            .iter()
            .filter_map(|s| s.get("id").and_then(Value::as_str).map(str::to_string))
            .collect()
    });
    let mut state_map: Map<String, Value> = initial_state
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut bound: Vec<(String, Bound)> = Vec::new();
    let mut node_of: Vec<(String, String)> = Vec::new();
    let mut summary: Vec<(String, String)> = Vec::new();
    for (sid, entry) in &state_map {
        if let Some(bound_value) = entry.get("bound") {
            let home = bound_value.get("home").and_then(Value::as_str).unwrap_or(HUB).to_string();
            let policy = bound_value.get("policy").and_then(Value::as_str).unwrap_or("open").to_string();
            let sources = bound_value
                .get("sources")
                .and_then(Value::as_array)
                .map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect())
                .unwrap_or_default();
            bound.push((sid.clone(), Bound { home, policy, sources }));
        }
        if let Some(node) = entry.get("node").and_then(Value::as_str) {
            node_of.push((sid.clone(), node.to_string()));
        }
        if let Some(policy) = entry.get("summary").and_then(Value::as_str) {
            summary.push((sid.clone(), policy.to_string()));
        }
    }
    let mut step_views: Vec<Value> = Vec::new();
    let mut moves: Vec<Value> = Vec::new();
    let mut needs: Vec<Value> = Vec::new();
    for id in &ordered {
        let Some(step) = steps.iter().find(|s| s.get("id").and_then(Value::as_str) == Some(id.as_str())) else {
            continue;
        };
        let card_id = step.get("cardId").and_then(Value::as_str).unwrap_or("");
        let Some(card) = card_of(store, card_id) else { continue };
        let (target, skill) = target_of(&card);
        let consumers = consumers_override.unwrap_or_else(|| {
            steps
                .iter()
                .filter(|s| {
                    s.get("inputs").and_then(Value::as_object).map(|inputs| {
                        inputs.values().any(|r| {
                            r.as_str().map(|t| t.starts_with(&format!("step:{id}."))).unwrap_or(false)
                        })
                    }).unwrap_or(false)
                })
                .count()
        });
        let mut free: Vec<Value> = Vec::new();
        let mut restricted: Vec<Restricted> = Vec::new();
        for (port, reference) in step.get("inputs").and_then(Value::as_object).cloned().unwrap_or_default() {
            let Some(reference) = reference.as_str().map(str::to_string) else { continue };
            if let Some(card_ref) = reference.strip_prefix("card:") {
                let cid = card_ref.split('@').next().unwrap_or(card_ref);
                if let Some(c) = card_of(store, cid) {
                    let (policy, _) = policy_of(store, &c);
                    if policy == "open" {
                        let from = home_of(&c);
                        free.push(json!({ "what": cid, "label": card_name(store, cid), "from": from, "cardId": cid }));
                    } else {
                        restricted.push(Restricted {
                            port: port.clone(),
                            what: cid.to_string(),
                            card_id: Some(cid.to_string()),
                            bound: Bound { home: home_of(&c), policy, sources: vec![cid.to_string()] },
                        });
                    }
                }
            } else if let Some(rest) = reference.strip_prefix("step:") {
                let source = rest.split('.').next().unwrap_or("").to_string();
                let src_bound = bound.iter().find(|(sid, _)| *sid == source).map(|(_, b)| b.clone());
                match src_bound {
                    Some(b) => restricted.push(Restricted {
                        port: port.clone(),
                        what: rest.to_string(),
                        card_id: None,
                        bound: b,
                    }),
                    None => free.push(json!({
                        "what": rest,
                        "label": rest,
                        "from": node_of.iter().find(|(sid, _)| *sid == source).map(|(_, n)| n.clone()).unwrap_or_else(|| HUB.to_string()),
                        "summaryOf": summary.iter().find(|(sid, _)| *sid == source).map(|(_, p)| p.clone()),
                    })),
                }
            }
        }
        // Candidate nodes: the operator's own, or a locked node that holds a
        // restricted input and can run this operator.
        let mut candidates: Vec<String> = vec![target.clone()];
        for r in &restricted {
            if r.bound.home != target && can_run(store, &r.bound.home, &skill) && !candidates.contains(&r.bound.home) {
                candidates.push(r.bound.home.clone());
            }
        }
        let rate = |node: &str| -> i32 {
            let mut rank = 0;
            for r in &restricted {
                if domain_of(store, &r.bound.home) == domain_of(store, node) {
                    continue;
                }
                for s in &r.bound.sources {
                    if let Some(c) = card_of(store, s) {
                        let (policy, _) = policy_of(store, &c);
                        rank = rank.max(match policy.as_str() {
                            "stay" => 3,
                            "ask" => {
                                if live_grant(store, s, node, project_id).is_some() { 1 } else { 2 }
                            }
                            _ => 0,
                        });
                    }
                }
            }
            rank
        };
        let node = candidates
            .iter()
            .min_by_key(|n| rate(n))
            .cloned()
            .unwrap_or_else(|| target.clone());
        let mut in_place: Vec<(String, String)> = Vec::new();
        let mut step_moves: Vec<Value> = Vec::new();
        for f in &free {
            let from = f.get("from").and_then(Value::as_str).unwrap_or(HUB);
            if from != node {
                let summary_of = f.get("summaryOf").and_then(Value::as_str);
                step_moves.push(json!({
                    "step": id, "what": f.get("what"), "label": f.get("label"), "cardId": f.get("cardId"),
                    "from": from, "to": node,
                    "policy": summary_of.unwrap_or("open"),
                    "basis": if summary_of.is_some() { "summary" } else { "open" },
                    "crosses": domain_of(store, from) != domain_of(store, &node),
                }));
            }
        }
        for r in &restricted {
            if r.bound.home == node {
                if let Some(card_id) = &r.card_id {
                    in_place.push((r.port.clone(), card_id.clone()));
                }
                continue;
            }
            if domain_of(store, &r.bound.home) == domain_of(store, &node) {
                step_moves.push(json!({
                    "step": id, "what": r.what,
                    "label": r.card_id.as_deref().map(|c| card_name(store, c)).unwrap_or(r.what.clone()),
                    "cardId": r.card_id, "from": r.bound.home, "to": node,
                    "policy": r.bound.policy, "basis": "same_domain",
                    "crosses": false,
                }));
                continue;
            }
            for s in &r.bound.sources {
                let policy = card_of(store, s).map(|c| policy_of(store, &c).0).unwrap_or_else(|| "open".into());
                let owner = card_of(store, s).and_then(|c| policy_of(store, &c).1);
                let grant = if policy == "ask" { live_grant(store, s, &node, project_id) } else { None };
                if let Some(grant) = grant {
                    step_moves.push(json!({
                        "step": id, "what": r.what, "label": card_name(store, s), "cardId": s,
                        "from": r.bound.home, "to": node, "policy": policy, "basis": "grant",
                        "grant": grant.get("id"),
                        "crosses": domain_of(store, &r.bound.home) != domain_of(store, &node),
                    }));
                    continue;
                }
                needs.push(json!({
                    "step": id, "cardId": s, "label": card_name(store, s),
                    "from": r.bound.home, "to": node, "policy": policy,
                    "status": if policy == "ask" { "ask" } else { "blocked" },
                    "kind": "data", "owner": owner,
                    "why": format!("{} cannot run {}", r.bound.home, if skill.is_empty() { card_id } else { &skill }),
                }));
            }
        }
        // The operator's output: restricted data in another shape stays on the node
        // unless it is a summary (figures per zone go anywhere).
        let summarises = skill == "uncertainty-note"
            || card
                .pointer("/invocable/inputs")
                .and_then(Value::as_array)
                .map(|ports| {
                    ports.iter().any(|p| p.get("name").and_then(Value::as_str) == Some("zones"))
                        && !restricted.iter().any(|r| r.port == "zones")
                })
                .unwrap_or(false);
        let mut held = false;
        let mut released = false;
        if !restricted.is_empty() && !summarises {
            if domain_of(store, &node) != "platform" {
                let sources: Vec<String> = {
                    let mut list: Vec<String> = Vec::new();
                    for r in &restricted {
                        for s in &r.bound.sources {
                            if !list.contains(s) {
                                list.push(s.clone());
                            }
                        }
                    }
                    list
                };
                let grants: Vec<Option<Value>> = sources
                    .iter()
                    .map(|s| {
                        let policy = card_of(store, s).map(|c| policy_of(store, &c).0).unwrap_or_default();
                        if policy == "ask" { live_grant(store, s, HUB, project_id) } else { None }
                    })
                    .collect();
                if !grants.is_empty() && grants.iter().all(|g| g.is_some()) {
                    released = true;
                    for (i, grant) in grants.iter().enumerate() {
                        if let Some(grant) = grant {
                            step_moves.push(json!({
                                "step": id, "what": format!("{id} (result)"), "label": card_name(store, &sources[i]),
                                "cardId": sources[i], "from": node, "to": HUB, "policy": "ask",
                                "basis": "grant", "grant": grant.get("id"),
                                "crosses": domain_of(store, &node) != domain_of(store, HUB),
                            }));
                        }
                    }
                } else {
                    held = true;
                    if consumers == 0 {
                        for s in &sources {
                            let (policy, owner) = card_of(store, s).map(|c| policy_of(store, &c)).unwrap_or(("open".into(), None));
                            needs.push(json!({
                                "step": id, "cardId": s, "label": card_name(store, s),
                                "from": node, "to": HUB, "policy": policy,
                                "status": if policy == "ask" { "ask" } else { "blocked" },
                                "kind": "result", "owner": owner,
                                "why": format!("the result of {id} is this data in another shape, so it is kept on {node}"),
                            }));
                        }
                    }
                }
            }
            let policy = restricted
                .iter()
                .map(|r| r.bound.policy.clone())
                .max_by_key(|p| policy_rank(p))
                .unwrap_or_else(|| "open".into());
            let sources: Vec<String> = {
                let mut list: Vec<String> = Vec::new();
                for r in &restricted {
                    for s in &r.bound.sources {
                        if !list.contains(s) {
                            list.push(s.clone());
                        }
                    }
                }
                list
            };
            let home = if released { HUB.to_string() } else { node.clone() };
            bound.push((id.clone(), Bound { home: home.clone(), policy, sources }));
            node_of.push((id.clone(), home));
        } else if !restricted.is_empty() {
            let policy = restricted
                .iter()
                .map(|r| r.bound.policy.clone())
                .max_by_key(|p| policy_rank(p))
                .unwrap_or_else(|| "open".into());
            summary.push((id.clone(), policy));
            node_of.push((id.clone(), node.clone()));
        } else {
            node_of.push((id.clone(), node.clone()));
        }
        if node != target || held || released || !in_place.is_empty() {
            step_views.push(json!({
                "step": id, "node": node, "planned": target, "moved": node != target,
                "inPlace": in_place.iter().map(|(_, c)| json!({ "id": c, "name": card_name(store, c) })).collect::<Vec<_>>(),
                "kept": held, "released": released,
            }));
        }
        for mut mv in step_moves {
            if let Some(obj) = mv.as_object_mut() {
                if let Some(card_id) = obj.get("cardId").and_then(Value::as_str) {
                    obj.insert("name".into(), json!(card_name(store, card_id)));
                }
            }
            moves.push(mv);
        }
        let mut entry = Map::new();
        if let Some((_, b)) = bound.iter().rev().find(|(sid, _)| sid == id) {
            entry.insert("bound".into(), bound_state(b));
        }
        if let Some((_, n)) = node_of.iter().rev().find(|(sid, _)| sid == id) {
            entry.insert("node".into(), json!(n));
        }
        if let Some((_, p)) = summary.iter().rev().find(|(sid, _)| sid == id) {
            entry.insert("summary".into(), json!(p));
        }
        state_map.insert(id.clone(), Value::Object(entry));
    }
    let ok = !needs.iter().any(|n| n.get("kind").and_then(Value::as_str) == Some("data"));
    let needs_view: Vec<Value> = needs
        .into_iter()
        .map(|mut need| {
            if let Some(obj) = need.as_object_mut() {
                let to = obj.get("to").and_then(Value::as_str).unwrap_or("").to_string();
                let owner = obj.get("owner").and_then(Value::as_str).map(str::to_string);
                let mine = user
                    .map(|user| owner.as_deref().map(|o| o == user.id).unwrap_or(user.role == gh_core::Role::Admin))
                    .unwrap_or(false);
                if let Some(card_id) = obj.get("cardId").and_then(Value::as_str) {
                    obj.insert("name".into(), json!(card_name(store, card_id)));
                }
                obj.insert("toName".into(), json!(if to == "*" { "any node".to_string() } else if to == HUB { "GeoHarness (results shown here)".to_string() } else { to }));
                obj.insert("mine".into(), json!(mine));
                if let Some(owner) = owner {
                    let state = store.lock();
                    let name = state.users.iter().find(|u| u.id == owner).map(|u| u.name.clone());
                    drop(state);
                    obj.insert("ownerName".into(), json!(name));
                }
            }
            need
        })
        .collect();
    (json!({ "ok": ok, "steps": step_views, "moves": moves, "needs": needs_view }), Value::Object(state_map))
}

/// Mark the approvals a placement relied on as used by one run. A `once`
/// grant becomes exhausted this way; `project` and `always` grants keep their
/// scope but gain the run in their history. Mirrors the TypeScript mover's
/// `commit(runId)`. Only the executor calls this, after preflight passes — the
/// read-only `/api/movement/check` never does.
pub fn commit(store: &Shared, placement: &Value, run_id: &str) -> Result<(), String> {
    let mut ids: Vec<String> = placement
        .get("moves")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|m| m.get("basis").and_then(Value::as_str) == Some("grant"))
        .filter_map(|m| m.get("grant").and_then(Value::as_str).map(str::to_string))
        .collect();
    ids.sort();
    ids.dedup();
    if ids.is_empty() {
        return Ok(());
    }
    let at = gh_core::now_iso();
    let mut state = store.lock();
    let list = state
        .extra
        .entry("grants".to_string())
        .or_insert_with(|| json!([]));
    for grant in list.as_array_mut().into_iter().flatten() {
        let Some(id) = grant.get("id").and_then(Value::as_str) else { continue };
        if !ids.iter().any(|used| used == id) {
            continue;
        }
        let uses = grant
            .as_object_mut()
            .and_then(|g| g.get_mut("uses"))
            .and_then(Value::as_array_mut);
        match uses {
            Some(uses) => {
                if !uses.iter().any(|u| u.get("runId").and_then(Value::as_str) == Some(run_id)) {
                    uses.push(json!({ "runId": run_id, "at": at }));
                }
            }
            None => {
                grant["uses"] = json!([{ "runId": run_id, "at": at }]);
            }
        }
    }
    store.save(&state).map_err(|error| error.to_string())
}

/// One sentence per thing that stops a run, for the run's error. The phrasing
/// follows the TypeScript `explainNeeds`.
pub fn explain_needs(needs: &[Value]) -> String {
    needs
        .iter()
        .filter(|n| n.get("kind").and_then(Value::as_str) == Some("data"))
        .map(|n| {
            let name = n
                .get("name")
                .or_else(|| n.get("label"))
                .or_else(|| n.get("cardId"))
                .and_then(Value::as_str)
                .unwrap_or("data");
            let policy = n.get("policy").and_then(Value::as_str).unwrap_or("");
            let from = n.get("from").and_then(Value::as_str).unwrap_or("?");
            let to = n.get("to").and_then(Value::as_str).unwrap_or("?");
            let why = n.get("why").and_then(Value::as_str).unwrap_or("");
            format!(
                "{name} ({}): {from} → {to} — {why}",
                if policy == "stay" { "stays on its node" } else { "needs its owner's approval to move" }
            )
        })
        .collect::<Vec<_>>()
        .join("; ")
}
