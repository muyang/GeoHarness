//! Running a plan: `executePlan()` from `server/executor.ts`./
//!
//! A run walks the plan's steps in dependency order, resolves each input to the
//! artifact an earlier step produced, invokes the card on the node its binding
//! names, and records evidence for every step — including the ones that could not
//! run. The evidence is the product here: a run that fails must say why, step by
//! step, rather than returning a bare error.
//!
//! What this port can execute today is deliberately narrow: a card bound to a
//! node that is registered in the federation. No node is registered in this build
//! yet, so every real step fails with that reason; the lifecycle, the evidence,
//! the acceptance record and the API shape are all exercised, and the moment a
//! node exists the same code path calls it.

use serde_json::{json, Map, Value};

use crate::store::Shared;

/// Where a step's input comes from: another step's port, or a card.
#[derive(Debug, Clone, PartialEq)]
pub enum InputRef {
    Step { step: String, port: String },
    Card(String),
}

pub fn parse_ref(reference: &str) -> Option<InputRef> {
    if let Some(rest) = reference.strip_prefix("step:") {
        let (step, port) = rest.split_once('.')?;
        return Some(InputRef::Step {
            step: step.to_string(),
            port: port.to_string(),
        });
    }
    if let Some(card) = reference.strip_prefix("card:") {
        return Some(InputRef::Card(card.to_string()));
    }
    // "@task.area" and friends are resolved by the runner, not by a card.
    None
}

/// Steps in dependency order: a step that reads `step:s1.…` comes after s1.
pub fn order(steps: &[Value]) -> Result<Vec<String>, String> {
    let ids: Vec<String> = steps
        .iter()
        .filter_map(|s| s.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    let mut incoming: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();
    for step in steps {
        let id = step.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        let mut deps = Vec::new();
        if let Some(inputs) = step.get("inputs").and_then(Value::as_object) {
            for reference in inputs.values().filter_map(Value::as_str) {
                if let Some(InputRef::Step { step: from, .. }) = parse_ref(reference) {
                    // A step that reads itself is a cycle, not a no-op.
                    deps.push(from);
                }
            }
        }
        incoming.insert(id, deps);
    }
    let mut ordered: Vec<String> = Vec::new();
    let mut remaining = ids.clone();
    while !remaining.is_empty() {
        let ready: Vec<String> = remaining
            .iter()
            .filter(|id| {
                incoming
                    .get(*id)
                    .map(|deps| deps.iter().all(|d| ordered.contains(d)))
                    .unwrap_or(true)
            })
            .cloned()
            .collect();
        if ready.is_empty() {
            return Err("CYCLE".to_string());
        }
        for id in &ready {
            ordered.push(id.clone());
        }
        remaining.retain(|id| !ready.contains(id));
    }
    Ok(ordered)
}

fn now() -> String {
    gh_core::now_iso()
}

/// The outputs a node returned, by port name.
///
/// A GeoMCP result carries the skill's outputs one level down
/// (`result.outputs.outputs.<port>`); nodes that answer with the output map
/// directly are accepted too, since that is the shape the SDK documents.
fn node_outputs(result: &Value) -> Map<String, Value> {
    let envelope = result.get("outputs");
    let inner = envelope
        .and_then(|o| o.get("outputs"))
        .or_else(|| result.get("outputs"));
    let Some(map) = inner.and_then(Value::as_object) else {
        return Map::new();
    };
    // The envelope also carries "checks"; outputs are what the card declares.
    // A null output is not a value: recording it would leave a hole the UI has to
    // guard against on every port, and it says nothing a missing key does not.
    let mut ports = Map::new();
    for (name, value) in map {
        if name == "checks" || value.is_null() {
            continue;
        }
        ports.insert(name.clone(), value.clone());
    }
    ports
}

/// The node a card runs on, from its binding (`geomcp://node/tool`) or provider.
fn node_of(card: &Value) -> String {
    let binding = card
        .get("invocable")
        .and_then(|i| i.get("binding"))
        .cloned()
        .unwrap_or(Value::Null);
    if let Some(uri) = binding.get("uri").and_then(Value::as_str) {
        if let Some(rest) = uri.strip_prefix("geomcp://") {
            if let Some((node, _)) = rest.split_once('/') {
                return node.to_string();
            }
        }
    }
    card.get("discoverable")
        .and_then(|d| d.get("provider"))
        .and_then(|p| p.get("node"))
        .and_then(Value::as_str)
        .unwrap_or("local")
        .to_string()
}

/// Registered nodes: what `GH_NODES` configures, plus any the state file lists.
fn registered_nodes(store: &Shared) -> Vec<String> {
    let mut ids: Vec<String> = crate::node::configured().into_iter().map(|n| n.id).collect();
    let state = store.lock();
    for node in &state.nodes {
        if let Some(id) = node.get("id").and_then(Value::as_str) {
            if !ids.iter().any(|known| known == id) {
                ids.push(id.to_string());
            }
        }
    }
    ids
}

fn card_by_id(store: &Shared, id: &str) -> Option<Value> {
    let state = store.lock();
    state
        .cards
        .iter()
        .chain(state.user_cards.iter())
        .find(|c| c.get("id").and_then(Value::as_str) == Some(id))
        .cloned()
}

struct StepOutcome {
    evidence: Value,
    ok: bool,
    /// The step's outputs by port name, taken from the node's answer.
    ports: Map<String, Value>,
}

/// One step: resolve inputs, invoke, record what happened.
fn task_bbox(task: &Value) -> Option<Vec<f64>> {
    task.get("area")
        .and_then(|a| a.get("value"))
        .and_then(|v| v.get("bbox"))
        .and_then(Value::as_array)
        .map(|b| b.iter().filter_map(Value::as_f64).collect::<Vec<f64>>())
        .filter(|b| b.len() == 4)
}

fn run_step(
    store: &Shared,
    step: &Value,
    task: &Value,
    run_id: &str,
    nodes: &[String],
    produced: &std::collections::HashMap<String, Map<String, Value>>,
) -> StepOutcome {
    let step_id = step.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    let card_id = step.get("cardId").and_then(Value::as_str).unwrap_or("").to_string();
    let started = now();
    let mut checks: Vec<Value> = Vec::new();
    let mut resolved = Map::new();

    let Some(card) = card_by_id(store, &card_id) else {
        return StepOutcome {
            evidence: json!({
                "stepId": step_id,
                "cardId": card_id,
                "version": "",
                "nodeId": "",
                "status": "failed",
                "startedAt": started,
                "finishedAt": now(),
                "checks": [{ "name": "card:known", "ok": false, "detail": "card is not in the catalogue" }],
                "outputs": {},
                "error": "card is not in the catalogue",
            }),
            ok: false,
            ports: Map::new(),
        };
    };
    let version = card.get("version").and_then(Value::as_str).unwrap_or("").to_string();
    let node = node_of(&card);

    // Every declared input must resolve before the card is called.
    let mut missing: Vec<String> = Vec::new();
    if let Some(inputs) = step.get("inputs").and_then(Value::as_object) {
        for (name, reference) in inputs {
            let reference = reference.as_str().unwrap_or("");
            match parse_ref(reference) {
                Some(InputRef::Step { step: from, port }) => {
                    let got = produced
                        .get(&from)
                        .and_then(|ports| ports.get(&port))
                        .cloned();
                    match got {
                        Some(value) => {
                            resolved.insert(name.clone(), value);
                        }
                        None => missing.push(name.clone()),
                    }
                }
                Some(InputRef::Card(id)) => {
                    match card_by_id(store, &id) {
                        // A card whose file is on this server is read here, so the
                        // operator receives the data itself rather than a name.
                        Some(referenced) if crate::local_adapter::is_local(&referenced) => {
                            let bbox = task_bbox(task);
                            match crate::local_adapter::read(
                                store,
                                &referenced,
                                bbox.as_deref(),
                                run_id,
                            ) {
                                Ok((ports, check)) => {
                                    checks.push(check);
                                    let artifact = ports
                                        .as_object()
                                        .and_then(|m| m.values().next().cloned())
                                        .unwrap_or_else(|| {
                                            json!({ "uri": format!("card://{id}"), "summary": id })
                                        });
                                    resolved.insert(name.clone(), artifact);
                                }
                                Err(error) => {
                                    checks.push(json!({
                                        "name": format!("read:{id}"), "ok": false, "detail": error
                                    }));
                                    missing.push(name.clone());
                                }
                            }
                        }
                        Some(_) => {
                            resolved.insert(
                                name.clone(),
                                json!({ "uri": format!("card://{id}"), "summary": id }),
                            );
                        }
                        None => missing.push(name.clone()),
                    }
                }
                None => missing.push(name.clone()),
            }
        }
    }
    checks.push(json!({
        "name": "inputs:connected",
        "ok": missing.is_empty(),
        "detail": if missing.is_empty() { Value::Null } else { json!(format!("missing: {}", missing.join(", "))) },
    }));
    if !missing.is_empty() {
        return StepOutcome {
            evidence: json!({
                "stepId": step_id, "cardId": card_id, "version": version, "nodeId": node,
                "status": "failed", "startedAt": started, "finishedAt": now(),
                "checks": checks, "outputs": {},
                "error": format!("Required input not connected: {}", missing.join(", ")),
            }),
            ok: false,
            ports: Map::new(),
        };
    }

    // Uploads and published results are held by GeoHarness itself: read here,
    // clipped to the request area, written under the run — no node involved.
    if crate::local_adapter::is_local(&card) {
        let bbox = task_bbox(task);
        return match crate::local_adapter::read(store, &card, bbox.as_deref(), run_id) {
            Ok((ports, check)) => {
                checks.push(check);
                let map: Map<String, Value> = ports
                    .as_object()
                    .cloned()
                    .unwrap_or_default();
                StepOutcome {
                    evidence: json!({
                        "stepId": step_id, "cardId": card_id, "version": version,
                        "nodeId": "local", "status": "ok",
                        "startedAt": started, "finishedAt": now(),
                        "checks": checks, "outputs": Value::Object(map.clone()),
                    }),
                    ok: true,
                    ports: map,
                }
            }
            Err(error) => StepOutcome {
                evidence: json!({
                    "stepId": step_id, "cardId": card_id, "version": version,
                    "nodeId": "local", "status": "failed",
                    "startedAt": started, "finishedAt": now(),
                    "checks": checks, "outputs": {}, "error": error,
                }),
                ok: false,
                ports: Map::new(),
            },
        };
    }

    // The federation is where cards run. With no node registered there is nobody
    // to ask, and saying so is the honest result — not a fabricated empty table.
    if !nodes.contains(&node) {
        // "local" is the in-process adapter, not a federated node: say which of
        // the two is missing, or the message sends people looking for a node.
        let detail = if node == "local" {
            "the local adapter is not part of this build".to_string()
        } else {
            format!("{node} is not registered in this deployment")
        };
        checks.push(json!({
            "name": "node:available",
            "ok": false,
            "detail": detail,
        }));
        return StepOutcome {
            evidence: json!({
                "stepId": step_id, "cardId": card_id, "version": version, "nodeId": node,
                "status": "failed", "startedAt": started, "finishedAt": now(),
                "checks": checks, "outputs": {},
                "error": if node == "local" {
                    format!("Card {card_id} cannot run: the local adapter is not part of this build.")
                } else {
                    format!("Card {card_id} is offline on {node}.")
                },
            }),
            ok: false,
            ports: Map::new(),
        };
    }

    // A registered node: ask it to run the skill the card binds to.
    checks.push(json!({ "name": "node:available", "ok": true }));
    let Some(node_config) = crate::node::find(&node) else {
        checks.push(json!({
            "name": "execute", "ok": false,
            "detail": format!("{node} is listed in the state file but has no URL configured"),
        }));
        return StepOutcome {
            evidence: json!({
                "stepId": step_id, "cardId": card_id, "version": version, "nodeId": node,
                "status": "failed", "startedAt": started, "finishedAt": now(),
                "checks": checks, "outputs": {},
                "error": format!("No URL is configured for node {node}."),
            }),
            ok: false,
            ports: Map::new(),
        };
    };
    let Some(skill) = crate::node::skill_of(&card) else {
        checks.push(json!({
            "name": "execute", "ok": false,
            "detail": "the card's binding names no GeoMCP skill",
        }));
        return StepOutcome {
            evidence: json!({
                "stepId": step_id, "cardId": card_id, "version": version, "nodeId": node,
                "status": "failed", "startedAt": started, "finishedAt": now(),
                "checks": checks, "outputs": {},
                "error": "The card's binding names no GeoMCP skill.".to_string(),
            }),
            ok: false,
            ports: Map::new(),
        };
    };
    let mut params_payload = step
        .get("params")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if let Some(bbox) = task
        .get("area")
        .and_then(|a| a.get("value"))
        .and_then(|v| v.get("bbox"))
    {
        params_payload.insert("bbox".to_string(), bbox.clone());
    }
    if let Some(period) = task.get("time").and_then(|t| t.get("value")) {
        if !period.is_null() {
            params_payload.insert("period".to_string(), period.clone());
        }
    }
    // A data card is a `layer.get`: the node resolves the card to its own layer
    // and gets the request area with it. Operators take the wired inputs.
    let payload = if card.get("type").and_then(Value::as_str) == Some("data") {
        let mut call = serde_json::Map::new();
        call.insert("skill".into(), json!(skill));
        call.insert("geocards".into(), json!([crate::node::sdk_id(&card_id)]));
        if let Some(bbox) = task
            .get("area")
            .and_then(|a| a.get("value"))
            .and_then(|v| v.get("bbox"))
        {
            call.insert("spatial".into(), json!({ "bbox": bbox, "crs": "EPSG:4326" }));
        }
        let mut params = serde_json::Map::new();
        if let Some(period) = task.get("time").and_then(|t| t.get("value")) {
            if !period.is_null() {
                params.insert("period".into(), period.clone());
            }
        }
        call.insert("params".into(), Value::Object(params));
        Value::Object(call)
    } else {
        // Operator skills read `inputs` (artifact objects, not names) and write
        // into `out_dir` on the node. Both processes see the same filesystem
        // here; a remote node would receive its own path scheme.
        let runs_root = std::env::var("GH_RUNS_DIR").unwrap_or_else(|_| {
            format!("{}/data/runs", std::env::current_dir().unwrap_or_default().display())
        });
        let out_dir = format!("{runs_root}/{run_id}/{step_id}");
        // The node validates a skill's required inputs against the request's
        // `params` object, so `inputs` and `out_dir` live inside it — the card's
        // own parameters travel alongside them.
        let mut skill_params = params_payload.clone();
        skill_params.insert("inputs".into(), Value::Object(resolved.clone()));
        skill_params.insert("out_dir".into(), json!(out_dir));
        json!({
            "skill": skill,
            "params": Value::Object(skill_params),
        })
    };
    let call = crate::node::execute(&node_config, payload);
    checks.push(json!({
        "name": "execute",
        "ok": call.ok,
        "detail": call.error.clone(),
    }));
    if !call.ok {
        return StepOutcome {
            evidence: json!({
                "stepId": step_id, "cardId": card_id, "version": version, "nodeId": node,
                "status": "failed", "startedAt": started, "finishedAt": now(),
                "checks": checks, "outputs": {},
                "error": call.error.unwrap_or_else(|| "the node refused the call".to_string()),
            }),
            ok: false,
            ports: Map::new(),
        };
    }
    let ports = node_outputs(&call.result);
    let evidence_outputs = if ports.is_empty() {
        let mut raw = Map::new();
        raw.insert("result".to_string(), call.result.clone());
        raw
    } else {
        ports.clone()
    };
    StepOutcome {
        evidence: json!({
            "stepId": step_id, "cardId": card_id, "version": version, "nodeId": node,
            "status": "ok", "startedAt": started, "finishedAt": now(),
            "checks": checks, "outputs": evidence_outputs,
        }),
        ok: true,
        ports,
    }
}

/// `executePlan()`: run every step, then record the run.
pub fn execute_plan(
    store: &Shared,
    plan: &Value,
    task: &Value,
    user: &gh_core::User,
    project: &gh_core::Project,
    session: Option<&str>,
) -> Result<Value, String> {
    let steps = plan
        .get("steps")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let ordered = order(&steps)?;
    let run_id = gh_core::new_id("run");
    let nodes = registered_nodes(store);
    let started = now();
    let began = std::time::Instant::now();

    let mut produced: std::collections::HashMap<String, Map<String, Value>> =
        std::collections::HashMap::new();
    let mut evidence: Vec<Value> = Vec::new();
    let mut failed = false;

    for id in &ordered {
        let Some(step) = steps
            .iter()
            .find(|s| s.get("id").and_then(Value::as_str) == Some(id.as_str()))
        else {
            continue;
        };
        // A file on someone's computer runs there — so running it is a question of
        // whether that computer was lent to this person, not of whether the plan
        // says the card is available.
        if let Some(card) = step
            .get("cardId")
            .and_then(Value::as_str)
            .and_then(|card_id| card_by_id(store, card_id))
        {
            if let Some(workspace_id) = card
                .get("extensions")
                .and_then(|e| e.get("workspace"))
                .and_then(|w| w.get("id"))
                .and_then(Value::as_str)
            {
                if !crate::workspaces::may_use(store, workspace_id, user) {
                    failed = true;
                    evidence.push(json!({
                        "stepId": id,
                        "cardId": step.get("cardId"),
                        "nodeId": node_of(&card),
                        "status": "failed",
                        "checks": [{
                            "name": "workspace:shared",
                            "ok": false,
                            "detail": crate::workspaces::not_shared(),
                        }],
                        "outputs": {},
                        "error": crate::workspaces::not_shared(),
                    }));
                    continue;
                }
            }
        }
        let outcome = run_step(store, step, task, &run_id, &nodes, &produced);
        if outcome.ok {
            // What the node returned becomes the step's ports, so the next step
            // receives the artifact itself (a path, a style, a table) rather than
            // a name it cannot open.
            produced.insert(id.clone(), outcome.ports.clone());
        } else {
            failed = true;
        }
        evidence.push(outcome.evidence);
    }

    let wall_ms = began.elapsed().as_millis() as u64;
    let run = json!({
        "id": run_id,
        "taskId": task.get("id"),
        "planId": plan.get("id"),
        "status": if failed { "failed" } else { "succeeded" },
        "evidence": evidence,
        "acceptance": {},
        "failure": if failed { json!("execution_failed") } else { Value::Null },
        "timing": { "wallMs": wall_ms, "workMs": wall_ms, "criticalPath": ordered, "criticalMs": wall_ms, "parallel": 1 },
        "userId": user.id,
        "projectId": project.id,
        "sessionId": session,
        "createdAt": started,
        "finishedAt": now(),
    });

    let mut state = store.lock();
    if !state
        .extra
        .get("runs")
        .and_then(Value::as_array)
        .map(|runs| runs.iter().any(|r| r.get("id") == run.get("id")))
        .unwrap_or(false)
    {
        state
            .extra
            .entry("runs".to_string())
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .expect("runs is an array")
            .push(run.clone());
    }
    if !state
        .extra
        .get("plans")
        .and_then(Value::as_array)
        .map(|plans| plans.iter().any(|p| p.get("id") == plan.get("id")))
        .unwrap_or(false)
    {
        state
            .extra
            .entry("plans".to_string())
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .expect("plans is an array")
            .push(plan.clone());
    }
    let tasks = state
        .extra
        .entry("tasks".to_string())
        .or_insert_with(|| json!([]));
    if !tasks
        .as_array()
        .map(|list| list.iter().any(|t| t.get("id") == task.get("id")))
        .unwrap_or(false)
    {
        tasks.as_array_mut().expect("tasks is an array").push(task.clone());
    }
    store.save(&state).map_err(|e| e.to_string())?;
    Ok(run)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn step(id: &str, inputs: Value) -> Value {
        json!({ "id": id, "cardId": "gc:operator/x", "inputs": inputs, "params": {} })
    }

    #[test]
    fn references_are_read_in_both_forms() {
        assert_eq!(
            parse_ref("step:s1.table"),
            Some(InputRef::Step { step: "s1".into(), port: "table".into() })
        );
        assert_eq!(parse_ref("card:gc:data/x"), Some(InputRef::Card("gc:data/x".into())));
        assert_eq!(parse_ref("@task.area"), None);
    }

    #[test]
    fn steps_come_after_the_steps_they_read() {
        let steps = vec![
            step("s2", json!({ "features": "step:s1.table" })),
            step("s1", json!({})),
        ];
        assert_eq!(order(&steps).unwrap(), vec!["s1", "s2"]);
    }

    #[test]
    fn a_cycle_is_refused_rather_than_looped() {
        let steps = vec![
            step("a", json!({ "x": "step:b.out" })),
            step("b", json!({ "x": "step:a.out" })),
        ];
        assert_eq!(order(&steps).unwrap_err(), "CYCLE");
    }
}