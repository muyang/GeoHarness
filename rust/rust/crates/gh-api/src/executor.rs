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

/// Split a card reference's pinned period: `gc:data/x@2010` → (id, Some("2010")).
pub fn card_ref_parts(reference: &str) -> (String, Option<String>) {
    match reference.rsplit_once('@') {
        Some((id, period)) if !id.is_empty() && !period.is_empty() => (id.to_string(), Some(period.to_string())),
        _ => (reference.to_string(), None),
    }
}

/// The temporal object a data read sends for a pinned period or the task period.
fn request_temporal(task: &Value, pinned: Option<&str>) -> Option<Value> {
    if let Some(period) = pinned {
        if period == "latest" {
            return None;
        }
        if period.len() == 4 && period.chars().all(|c| c.is_ascii_digit()) {
            return Some(json!({ "start": format!("{period}-01-01"), "end": format!("{period}-12-31") }));
        }
        // `YYYY-MM-DD..YYYY-MM-DD` (internal) or the reference form
        // `YYYY-MM-DD/YYYY-MM-DD` (a pinned card ref): both carry a period.
        if let Some((a, b)) = period.split_once("..").or_else(|| period.split_once('/')) {
            return Some(json!({ "start": a, "end": b }));
        }
        if period.len() == 10 && period.as_bytes().get(4) == Some(&b'-') {
            return Some(json!({ "start": period, "end": period }));
        }
        return None;
    }
    let value = task.get("time")?.get("value")?;
    let start = value.get("start").and_then(Value::as_str)?;
    let end = value.get("end").and_then(Value::as_str)?;
    Some(json!({ "start": start, "end": end }))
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


// ── loop expansion ──────────────────────────────────────────────────────────
//
// `server/plan/expand.ts`, loop part: a group of steps runs once per value.
// Inside the body `card:<id>@each` reads the iteration's period; a reference to
// a sibling step stays in that iteration. Outside, `step:<id>.<port>[]` gathers
// every iteration as `<input>#0 …`, and a bare reference to a loop step is an
// error because it does not say which iteration it means.

#[derive(Clone, Debug, PartialEq)]
enum StepRefShape {
    Plain { step: String, port: String },
    Gather { step: String, port: String },
    Index { step: String, port: String, index: i64 },
}

fn step_ref_shape(reference: &str) -> Option<StepRefShape> {
    let rest = reference.strip_prefix("step:")?;
    let (step, port_part) = rest.split_once('.')?;
    let (port, shape) = if let Some(inner) = port_part.strip_suffix(']') {
        if let Some((port, index)) = inner.rsplit_once('[') {
            let shape = if index.is_empty() {
                StepRefShape::Gather { step: step.to_string(), port: port.to_string() }
            } else {
                let index = index.parse::<i64>().ok()?;
                StepRefShape::Index { step: step.to_string(), port: port.to_string(), index }
            };
            (port, Some(shape))
        } else {
            (port_part, None)
        }
    } else {
        (port_part, None)
    };
    Some(shape.unwrap_or_else(|| StepRefShape::Plain { step: step.to_string(), port: port.to_string() }))
}

fn value_text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => String::new(),
    }
}

/// `2015-03-01/2015-05-31` → `2015-03-01_2015-05-31`, as in the TypeScript expansion.
fn iter_label(value: &Value) -> String {
    let text = value_text(value);
    let mut label = String::new();
    let mut bad = false;
    for c in text.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
            label.push(c);
            bad = false;
        } else if !bad {
            label.push('_');
            bad = true;
        }
    }
    let short: String = label.chars().take(40).collect();
    if short.is_empty() { "v".to_string() } else { short }
}

/// Expand workflow and loop groups into flat steps. Without a store only the
/// loop forms are expanded (used by unit-level callers that have no catalogue).
pub fn expand_plan(plan: &Value) -> Result<Vec<Value>, String> {
    expand_plan_with(plan, None)
}

fn workflow_card(store: Option<&Shared>, id: &str) -> Option<Value> {
    let store = store?;
    let state = store.lock();
    state
        .cards
        .iter()
        .chain(state.user_cards.iter())
        .find(|c| c.get("id").and_then(Value::as_str) == Some(id))
        .cloned()
}

fn is_workflow(card: &Option<Value>) -> bool {
    card.as_ref()
        .map(|c| {
            c.get("type").and_then(Value::as_str) == Some("workflow")
                && c.pointer("/workflow/steps")
                    .and_then(Value::as_array)
                    .map(|steps| !steps.is_empty())
                    .unwrap_or(false)
        })
        .unwrap_or(false)
}

fn step_parts(reference: &str) -> Option<(&str, &str, &str)> {
    let rest = reference.strip_prefix("step:")?;
    let (step, tail) = rest.split_once('.')?;
    if step.is_empty() {
        return None;
    }
    let end = tail.find('[').unwrap_or(tail.len());
    let port = &tail[..end];
    if port.is_empty() {
        return None;
    }
    Some((step, port, &tail[end..]))
}

/// Inline workflow steps: a workflow card is replaced by its own steps, its
/// declared inputs feed their ports and its outputs name the inner step that
/// produces them. Nested workflows are expanded up to three levels, like the
/// TypeScript `expandPlan`.
fn expand_workflows(
    steps: &mut Vec<Value>,
    groups: &mut Vec<Value>,
    store: Option<&Shared>,
) -> Result<(), String> {
    for _depth in 0..3 {
        let workflows: Vec<Value> = steps
            .iter()
            .filter(|step| {
                let id = step.get("cardId").and_then(Value::as_str).unwrap_or("");
                is_workflow(&workflow_card(store, id))
            })
            .cloned()
            .collect();
        if workflows.is_empty() {
            break;
        }
        for step in workflows {
            let Some(wid) = step.get("id").and_then(Value::as_str).map(str::to_string) else { continue };
            let Some(card) = step.get("cardId").and_then(Value::as_str).and_then(|id| workflow_card(store, id)) else { continue };
            let Some(body) = card.get("workflow") else { continue };
            let body_steps = body.get("steps").and_then(Value::as_array).cloned().unwrap_or_default();
            if body_steps.is_empty() {
                continue;
            }
            let pre = |id: &str| format!("{wid}-{id}");
            let inner_ids: std::collections::HashSet<String> = body_steps
                .iter()
                .filter_map(|x| x.get("id").and_then(Value::as_str).map(str::to_string))
                .collect();
            let reref = |reference: &str| -> String {
                if let Some((from, _, _)) = step_parts(reference) {
                    if inner_ids.contains(from) {
                        let prefixed = pre(from);
                        return format!("step:{prefixed}{}", &reference[5 + from.len()..]);
                    }
                }
                reference.to_string()
            };
            let title_base = step
                .get("title")
                .and_then(Value::as_str)
                .or_else(|| card.pointer("/discoverable/name/en").and_then(Value::as_str))
                .unwrap_or(&wid)
                .to_string();
            let mut inner: Vec<Value> = Vec::new();
            for x in &body_steps {
                let Some(xid) = x.get("id").and_then(Value::as_str) else { continue };
                let mut inputs = Map::new();
                for (key, reference) in x.get("inputs").and_then(Value::as_object).cloned().unwrap_or_default() {
                    if let Some(text) = reference.as_str() {
                        inputs.insert(key, json!(reref(text)));
                    } else {
                        inputs.insert(key, reference);
                    }
                }
                let mut copy = x.clone();
                copy["id"] = json!(pre(xid));
                copy["inputs"] = Value::Object(inputs);
                copy["title"] = json!(format!("{title_base} · {xid}"));
                inner.push(copy);
            }
            // Exposed inputs feed the inner ports named in `to`.
            let declared_inputs: std::collections::HashSet<String> = body
                .get("inputs")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|i| i.get("name").and_then(Value::as_str).map(str::to_string))
                .collect();
            if let Some(provided) = step.get("inputs").and_then(Value::as_object) {
                for key in provided.keys() {
                    if !declared_inputs.contains(key) {
                        return Err(format!("Workflow {} has no input \"{key}\".", card.get("id").and_then(Value::as_str).unwrap_or("")));
                    }
                }
            }
            for input in body.get("inputs").and_then(Value::as_array).into_iter().flatten() {
                let name = input.get("name").and_then(Value::as_str).unwrap_or("");
                let Some(reference) = step.get("inputs").and_then(|i| i.get(name)).and_then(Value::as_str) else {
                    return Err(format!("Input \"{name}\" of workflow step {wid} is not connected."));
                };
                for target in input.get("to").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
                    let Some((sid, port)) = target.split_once('.') else {
                        return Err(format!("Workflow {} routes input \"{name}\" to {target}, which it does not have.", card.get("id").and_then(Value::as_str).unwrap_or("")));
                    };
                    let t = inner
                        .iter_mut()
                        .find(|x| x.get("id").and_then(Value::as_str) == Some(pre(sid).as_str()))
                        .ok_or_else(|| format!("Workflow {} routes input \"{name}\" to {target}, which it does not have.", card.get("id").and_then(Value::as_str).unwrap_or("")))?;
                    let mut inputs = t.get("inputs").and_then(Value::as_object).cloned().unwrap_or_default();
                    inputs.insert(port.to_string(), json!(reference));
                    t["inputs"] = Value::Object(inputs);
                }
            }
            // Which internal step produces each exposed output.
            let mut consumed: std::collections::HashSet<String> = std::collections::HashSet::new();
            for x in &body_steps {
                for reference in x.get("inputs").and_then(Value::as_object).into_iter().flat_map(|m| m.values()) {
                    if let Some(reference) = reference.as_str() {
                        if let Some((sid, _, _)) = step_parts(reference) {
                            consumed.insert(sid.to_string());
                        }
                    }
                }
            }
            let sink = body_steps
                .iter()
                .rev()
                .find(|x| {
                    x.get("id")
                        .and_then(Value::as_str)
                        .map(|id| !consumed.contains(id))
                        .unwrap_or(false)
                })
                .and_then(|x| x.get("id").and_then(Value::as_str));
            let outputs = body.get("outputs").and_then(Value::as_array).cloned().unwrap_or_default();
            let out_for = |port: &str| -> Option<String> {
                if let Some(output) = outputs.iter().find(|o| o.get("name").and_then(Value::as_str) == Some(port)) {
                    let from = output.get("from").and_then(Value::as_str)?;
                    let (sid, tail) = from.split_once('.')?;
                    return Some(format!("{}.{}", pre(sid), tail));
                }
                if outputs.is_empty() {
                    sink.map(|sink| format!("{}.{port}", pre(sink)))
                } else {
                    None
                }
            };
            // Consumers of the workflow outputs read the internal step that
            // produces them; the suffix (gather/index) is kept.
            for other in steps.iter_mut() {
                let Some(inputs) = other.get("inputs").and_then(Value::as_object).cloned() else { continue };
                let mut changed = false;
                let mut replaced = Map::new();
                for (key, reference) in inputs {
                    let Some(text) = reference.as_str() else {
                        replaced.insert(key, reference);
                        continue;
                    };
                    if let Some((sid, port, suffix)) = step_parts(text) {
                        if sid == wid {
                            let mapped = out_for(port).ok_or_else(|| format!("Workflow {} has no output \"{port}\".", card.get("id").and_then(Value::as_str).unwrap_or("")))?;
                            replaced.insert(key, json!(format!("step:{mapped}{suffix}")));
                            changed = true;
                            continue;
                        }
                    }
                    replaced.insert(key, reference);
                }
                if changed {
                    other["inputs"] = Value::Object(replaced);
                }
            }
            let inner_ids_out: Vec<String> = inner.iter().filter_map(|x| x.get("id").and_then(Value::as_str).map(str::to_string)).collect();
            for group in groups.iter_mut() {
                if let Some(list) = group.get("steps").and_then(Value::as_array) {
                    if list.iter().any(|v| v.as_str() == Some(wid.as_str())) {
                        let mut replaced: Vec<Value> = Vec::new();
                        for v in list {
                            if v.as_str() == Some(wid.as_str()) {
                                replaced.extend(inner_ids_out.iter().map(|id| json!(id)));
                            } else {
                                replaced.push(v.clone());
                            }
                        }
                        group["steps"] = Value::Array(replaced);
                    }
                }
            }
            for group in body.get("groups").and_then(Value::as_array).into_iter().flatten() {
                let mut copy = group.clone();
                if let Some(gid) = group.get("id").and_then(Value::as_str) {
                    copy["id"] = json!(pre(gid));
                }
                if let Some(list) = group.get("steps").and_then(Value::as_array) {
                    copy["steps"] = Value::Array(list.iter().filter_map(Value::as_str).map(|id| json!(pre(id))).collect());
                }
                groups.push(copy);
            }
            // Replace the workflow step by its inner steps, in place.
            if let Some(position) = steps.iter().position(|x| x.get("id").and_then(Value::as_str) == Some(wid.as_str())) {
                steps.splice(position..=position, inner);
            }
        }
    }
    Ok(())
}

/// The full expansion: workflow cards, then loop groups.
pub fn expand_plan_with(plan: &Value, store: Option<&Shared>) -> Result<Vec<Value>, String> {
    let mut steps = plan
        .get("steps")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut groups = plan
        .get("groups")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    expand_workflows(&mut steps, &mut groups, store)?;
    let fallbacks = plan
        .get("fallbacks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut group_of: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    let mut values_of: std::collections::HashMap<String, Vec<Value>> = std::collections::HashMap::new();
    let mut over_of: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    for group in &groups {
        let gid = group.get("id").and_then(Value::as_str).ok_or("a loop has no id")?.to_string();
        let values = group
            .get("values")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let over = group.get("over").and_then(Value::as_str).unwrap_or("period").to_string();
        let mut labels = std::collections::HashSet::new();
        for v in &values {
            let label = iter_label(v);
            if !labels.insert(label.clone()) {
                return Err(format!("Loop {gid} repeats a value."));
            }
        }
        for id in group.get("steps").and_then(Value::as_array).cloned().unwrap_or_default() {
            let Some(id) = id.as_str() else { continue };
            if !steps.iter().any(|s| s.get("id").and_then(Value::as_str) == Some(id)) {
                return Err(format!("Loop {gid} lists step {id}, which the plan does not have."));
            }
            if group_of.insert(id.to_string(), gid.clone()).is_some() {
                return Err(format!("Step {id} is in two loops; loops cannot share or nest steps."));
            }
        }
        values_of.insert(gid.clone(), values);
        over_of.insert(gid, over);
    }
    for f in &fallbacks {
        for key in ["step", "use"] {
            if let Some(id) = f.get(key).and_then(Value::as_str) {
                if let Some(gid) = group_of.get(id) {
                    return Err(format!("Step {id} is inside loop {gid}; fallbacks are not allowed in a loop."));
                }
            }
        }
    }

    let mut expanded: Vec<Value> = Vec::new();
    for step in &steps {
        let sid = step.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        if let Some(gid) = group_of.get(&sid) {
            let values = values_of.get(gid).cloned().unwrap_or_default();
            let gids = gid.clone();
            for (index, value) in values.iter().enumerate() {
                let label = iter_label(value);
                let mut copy = step.clone();
                copy["id"] = json!(format!("{sid}-{label}"));
                if let Some(title) = step.get("title").and_then(Value::as_str) {
                    copy["title"] = json!(format!("{title} · {}", value_text(value)));
                }
                if let Some(inputs) = step.get("inputs").and_then(Value::as_object) {
                    let mut map = Map::new();
                    for (k, reference) in inputs {
                        let r = reference.as_str().unwrap_or("");
                        let nr = if let Some(prefix) = r.strip_suffix("@each") {
                            format!("{prefix}@{}", value_text(value))
                        } else if let Some(parts) = step_ref_shape(r) {
                            match &parts {
                                StepRefShape::Plain { step: from, port } if group_of.get(from) == Some(&gids) => {
                                    if from == &sid {
                                        return Err(format!("Step {sid} reads itself ({r}); steps must form a DAG."));
                                    }
                                    format!("step:{from}-{label}.{port}")
                                }
                                StepRefShape::Gather { step: from, .. } if group_of.get(from) == Some(&gids) => {
                                    return Err(format!("Step {sid} gathers from its own loop ({r}); gather from a step outside the loop."));
                                }
                                StepRefShape::Index { step: from, .. } if from == &sid => {
                                    return Err(format!("Step {sid} indexes itself ({r})."));
                                }
                                _ => r.to_string(),
                            }
                        } else {
                            if r.ends_with("@each") {
                                return Err(format!("Step {sid} reads {r}, but \"@each\" only means something inside a loop."));
                            }
                            r.to_string()
                        };
                        map.insert(k.clone(), json!(nr));
                    }
                    copy["inputs"] = Value::Object(map);
                }
                if let Some(params) = step.get("params").and_then(Value::as_object) {
                    let mut map = Map::new();
                    for (k, p) in params {
                        let np = if p.as_str() == Some("$each") {
                            if over_of.get(gid) == Some(&"param".to_string()) && value.is_number() {
                                value.clone()
                            } else {
                                json!(value_text(value))
                            }
                        } else {
                            p.clone()
                        };
                        map.insert(k.clone(), np);
                    }
                    copy["params"] = Value::Object(map);
                }
                copy["_origin"] = json!({"group": gid, "value": value_text(value), "index": index});
                expanded.push(copy);
            }
        } else {
            let mut copy = step.clone();
            if let Some(inputs) = step.get("inputs").and_then(Value::as_object) {
                let mut map = Map::new();
                for (k, reference) in inputs {
                    let r = reference.as_str().unwrap_or("");
                    if r.ends_with("@each") {
                        return Err(format!("Step {sid} reads {r}, but \"@each\" only means something inside a loop."));
                    }
                    match step_ref_shape(r) {
                        Some(StepRefShape::Gather { step: from, port }) => {
                            let Some(vals) = values_of.get(&group_of.get(&from).cloned().unwrap_or_default()) else {
                                return Err(format!("Step {sid} gathers {r}, but step {from} is not in a loop."));
                            };
                            for (i, v) in vals.iter().enumerate() {
                                let label = iter_label(v);
                                map.insert(format!("{k}#{i}"), json!(format!("step:{from}-{label}.{port}")));
                            }
                        }
                        Some(StepRefShape::Index { step: from, port, index }) => {
                            let Some(vals) = values_of.get(&group_of.get(&from).cloned().unwrap_or_default()) else {
                                return Err(format!("Step {sid} indexes {r}, but step {from} is not in a loop."));
                            };
                            let n = if index < 0 { vals.len() as i64 + index } else { index };
                            if n < 0 || n as usize >= vals.len() {
                                return Err(format!("Step {sid} reads iteration {index} of loop {from}, which has {} values.", vals.len()));
                            }
                            let label = iter_label(&vals[n as usize]);
                            map.insert(k.clone(), json!(format!("step:{from}-{label}.{port}")));
                        }
                        Some(StepRefShape::Plain { step: from, .. }) => {
                            if group_of.contains_key(&from) {
                                return Err(format!("Step {sid} reads {r} from loop {} without saying which iterations: use \"[]\" for all, or \"[0]\", \"[-1]\" for one.", group_of[&from]));
                            }
                            map.insert(k.clone(), json!(r));
                        }
                        None => {
                            map.insert(k.clone(), json!(r));
                        }
                    }
                }
                copy["inputs"] = Value::Object(map);
            }
            if let Some(params) = step.get("params").and_then(Value::as_object) {
                if params.values().any(|p| p.as_str() == Some("$each")) {
                    return Err(format!("Step {sid} sets a parameter to \"$each\" outside a loop."));
                }
            }
            expanded.push(copy);
        }
    }
    Ok(expanded)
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

/// What a node needs of an input; every file also gets a short-lived link, so
/// a node that cannot read this host's path can fetch it (`blob::offer`).
fn linked_value(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(linked_value).collect()),
        Value::Object(_) => {
            if value.get("local").is_some() || value.get("keptOn").is_some() {
                return value.clone();
            }
            let Some(path) = value.get("path").and_then(Value::as_str) else {
                return value.clone();
            };
            let mut out = value.clone();
            if out.get("url").is_none() {
                if let Some(url) = crate::blob::offer(path) {
                    out["url"] = json!(url);
                }
            }
            if out.get("etag").is_none() {
                if let Some(etag) = crate::blob::etag(path) {
                    out["etag"] = json!(etag);
                }
            }
            out
        }
        _ => value.clone(),
    }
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


/// Read a data card from the node that holds it, for an operator that names the
/// card directly (`card:gc:data/...`) instead of a prior step's output.
///
/// The TS executor reads data through `readData` in both cases; without this the
/// operator would receive only `{uri: "card://..."}` and fail with missing paths.

/// `requestSpatial()`: WGS84 → UTM (Snyder's series; sub-metre in the zone), so a
/// card whose CRS is projected is asked in its own coordinates. The contract gate
/// compares in the card's CRS — a WGS84 bbox against a UTM coverage bbox can
/// only fail, which is exactly what a composite step reading the flood mask hit.
fn utm(lon: f64, lat: f64, zone: u32, south: bool) -> (f64, f64) {
    let a = 6_378_137.0;
    let f = 1.0 / 298.257_223_563;
    let k0 = 0.999_6;
    let e2 = f * (2.0 - f);
    let ep2 = e2 / (1.0 - e2);
    let phi = lat.to_radians();
    let lambda0 = (((zone as f64 - 1.0) * 6.0 - 180.0 + 3.0) * std::f64::consts::PI) / 180.0;
    let sin_phi = phi.sin();
    let cos_phi = phi.cos();
    let tan_phi = phi.tan();
    let n = a / (1.0 - e2 * sin_phi * sin_phi).sqrt();
    let t = tan_phi * tan_phi;
    let c = ep2 * cos_phi * cos_phi;
    let x = cos_phi * (lon.to_radians() - lambda0);
    let m = a
        * ((1.0 - e2 / 4.0 - 3.0 * e2 * e2 / 64.0 - 5.0 * e2 * e2 * e2 / 256.0) * phi
            - (3.0 * e2 / 8.0 + 3.0 * e2 * e2 / 32.0 + 45.0 * e2 * e2 * e2 / 1024.0) * (2.0 * phi).sin()
            + (15.0 * e2 * e2 / 256.0 + 45.0 * e2 * e2 * e2 / 1024.0) * (4.0 * phi).sin()
            - (35.0 * e2 * e2 * e2 / 3072.0) * (6.0 * phi).sin());
    let easting = k0
        * n
        * (x + (1.0 - t + c) * x.powi(3) / 6.0
            + (5.0 - 18.0 * t + t * t + 72.0 * c - 58.0 * ep2) * x.powi(5) / 120.0)
        + 500_000.0;
    let north = k0
        * (m + n * tan_phi
            * (x * x / 2.0
                + (5.0 - t + 9.0 * c + 4.0 * c * c) * x.powi(4) / 24.0
                + (61.0 - 58.0 * t + t * t + 600.0 * c - 330.0 * ep2) * x.powi(6) / 720.0));
    let northing = if south { north + 10_000_000.0 } else { north };
    (easting, northing)
}

/// The request bbox expressed in the card's CRS (WGS84 unless it is a UTM zone).
fn request_spatial(bbox: &[f64], crs: Option<&str>) -> Value {
    let utm_zone = crs.and_then(|c| {
        let rest = c.strip_prefix("EPSG:32")?;
        if rest.len() == 3 {
            let zone: u32 = rest[1..].parse().ok()?;
            match rest.as_bytes()[0] {
                b'6' => Some((zone, false)),
                b'7' => Some((zone, true)),
                _ => None,
            }
        } else {
            None
        }
    });
    let Some((zone, south)) = utm_zone else {
        return json!({ "bbox": bbox, "crs": "EPSG:4326" });
    };
    let [w, s, e, n] = [bbox[0], bbox[1], bbox[2], bbox[3]];
    let points = [
        (w, s), (w, n), (e, s), (e, n),
        ((w + e) / 2.0, s), ((w + e) / 2.0, n),
    ];
    let projected: Vec<(f64, f64)> = points.iter().map(|(x, y)| utm(*x, *y, zone, south)).collect();
    let xs: Vec<f64> = projected.iter().map(|p| p.0).collect();
    let ys: Vec<f64> = projected.iter().map(|p| p.1).collect();
    json!({
        "bbox": [
            xs.iter().cloned().fold(f64::INFINITY, f64::min),
            ys.iter().cloned().fold(f64::INFINITY, f64::min),
            xs.iter().cloned().fold(f64::NEG_INFINITY, f64::max),
            ys.iter().cloned().fold(f64::NEG_INFINITY, f64::max),
        ],
        "crs": crs.unwrap_or("EPSG:4326"),
    })
}

fn card_crs(card: &Value) -> Option<String> {
    card.pointer("/invocable/outputs/0/crs")
        .and_then(Value::as_str)
        .or_else(|| card.pointer("/discoverable/coverage/crs").and_then(Value::as_str))
        .map(str::to_string)
}

pub(crate) fn runs_root() -> std::path::PathBuf {
    std::env::var("GH_RUNS_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|_| {
            std::env::current_dir()
                .unwrap_or_default()
                .join("data")
                .join("runs")
        })
}

/// Materialise OGE references that are final results.
///
/// OGE operators compose scripts lazily: until `oge.export` is called the
/// output is only an expression. The reference TypeScript executor runs that
/// export for a final result so a case/story can actually show the map and the
/// report can list it. Rust used to leave the expression in evidence, which
/// made an otherwise successful case run look empty outside the canvas.
/// Returns false when a final result could not be materialised.
fn materialise_final_oge(
    run_id: &str,
    steps: &[Value],
    evidence: &mut [Value],
) -> bool {
    let consumed: std::collections::HashSet<String> = steps
        .iter()
        .filter_map(|step| step.get("inputs").and_then(Value::as_object))
        .flat_map(|inputs| inputs.values())
        .filter_map(Value::as_str)
        .filter_map(|reference| reference.strip_prefix("step:"))
        .filter_map(|rest| rest.split_once('.').map(|(step, _)| step.to_string()))
        .collect();
    let Some(oge) = crate::node::find("oge") else {
        return true;
    };
    let runs = runs_root();
    let mut all_ok = true;
    for entry in evidence.iter_mut() {
        let step_id = entry
            .get("stepId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if step_id.is_empty()
            || consumed.contains(&step_id)
            || entry.get("status").and_then(Value::as_str) != Some("ok")
        {
            continue;
        }
        let Some(outputs) = entry.get("outputs").and_then(Value::as_object).cloned() else { continue };
        let out_dir = runs.join(run_id).join(&step_id).join("oge");
        let mut checks: Vec<Value> = Vec::new();
        for (port, value) in outputs {
            let lazy = value.get("oge").is_some()
                && value.get("path").is_none()
                && value.get("keptOn").is_none();
            if !lazy {
                continue;
            }
            let payload = json!({
                "skill": "oge.export",
                "params": {
                    "inputs": { "value": value },
                    "params": { "name": format!("{step_id}_{port}") },
                    "out_dir": out_dir.to_string_lossy(),
                },
            });
            let call = crate::node::execute_with_timeout(&oge, payload, 600);
            if call.ok {
                let mut ports = node_outputs(&call.result);
                let _ = std::fs::create_dir_all(&out_dir);
                let transferred = bring_back_ports(&mut ports, &oge, &out_dir);
                match transferred {
                    Ok(mut trailer) if ports.values().next().is_some() => {
                        let mut materialised = ports.values().next().cloned().unwrap_or(Value::Null);
                        if let Some(obj) = materialised.as_object_mut() {
                            if let Some(semantic) = value.get("semantic") {
                                obj.insert("semantic".into(), semantic.clone());
                            }
                            if let Some(outputs) = entry.get_mut("outputs").and_then(Value::as_object_mut) {
                                outputs.insert(port.clone(), materialised.clone());
                            }
                        }
                        checks.append(&mut trailer);
                        checks.push(json!({
                            "name": "oge.executed",
                            "ok": true,
                            "detail": materialised.get("summary").cloned().unwrap_or(json!("OGE result materialised")),
                        }));
                    }
                    Ok(_) => {
                        all_ok = false;
                        checks.push(json!({
                            "name": "oge.executed",
                            "ok": false,
                            "detail": "OGE export returned no materialised value",
                        }));
                    }
                    Err(error) => {
                        all_ok = false;
                        checks.push(json!({
                            "name": "oge.executed",
                            "ok": false,
                            "detail": error,
                        }));
                    }
                }
            } else {
                all_ok = false;
                checks.push(json!({
                    "name": "oge.executed",
                    "ok": false,
                    "detail": call.error.unwrap_or_else(|| "OGE export failed".into()),
                }));
            }
        }
        if !checks.is_empty() {
            if let Some(list) = entry.get_mut("checks").and_then(Value::as_array_mut) {
                list.extend(checks);
            }
        }
    }
    all_ok
}

/// Pull result files a node kept on its own host into our run folder, and
/// rewrite each output path to the local copy. A local node's paths are left
/// alone; a remote node answers `/artifact`. This is the TypeScript
/// executor's `bringBack`, and it is what lets the next step read the file.
fn bring_back_value(
    value: &mut Value,
    node: &crate::node::Node,
    dest_dir: &std::path::Path,
    trailer: &mut Vec<Value>,
) -> Result<(), String> {
    let Some(obj) = value.as_object_mut() else { return Ok(()); };
    let pull = |obj: &mut Map<String, Value>, key: &str, trailer: &mut Vec<Value>| -> Result<(), String> {
        let Some(path) = obj.get(key).and_then(Value::as_str).map(str::to_string) else { return Ok(()); };
        if std::path::Path::new(&path).is_file() {
            return Ok(());
        }
        let name = path.rsplit('/').next().unwrap_or("artifact").to_string();
        let dest = dest_dir.join(format!("{}-{name}", node.id));
        // A node may not offer `/artifact` (a mock, or a node whose files are
        // actually visible here): keep its path and report the transfer, rather
        // than failing a step that may still run against the shared filesystem.
        match crate::node::fetch_artifact(node, &path, &dest) {
            Ok(bytes) => {
                obj.insert(key.to_string(), json!(dest.display().to_string()));
                trailer.push(json!({ "name": "transfer", "ok": true, "detail": format!("{name} ({:.2} MB) fetched from {}", bytes as f64 / 1e6, node.id) }));
            }
            Err(error) => {
                trailer.push(json!({ "name": "transfer", "ok": false, "detail": format!("{name}: {error}") }));
            }
        }
        Ok(())
    };
    pull(obj, "path", trailer)?;
    if let Some(preview) = obj.get_mut("preview").and_then(Value::as_object_mut) {
        if let Some(raster) = preview.get_mut("raster").and_then(Value::as_object_mut) {
            pull(raster, "png", trailer)?;
        }
    }
    Ok(())
}

/// Did the node keep this result on itself? `held` may sit on the result
/// envelope or just inside its outputs, depending on the node SDK.
fn result_held(result: &Value) -> bool {
    result.get("held").and_then(Value::as_bool).unwrap_or(false)
        || result.get("outputs").and_then(|o| o.get("held")).and_then(Value::as_bool).unwrap_or(false)
        || result.pointer("/outputs/outputs/held").and_then(Value::as_bool).unwrap_or(false)
}

/// The downstream-usable shape of a kept artifact: a path on its node and its
/// description. No preview, table, chart or JSON copy leaves the node.
fn kept_value(value: &Value, node: &str) -> Value {
    match value {
        Value::Object(obj) => {
            let mut out = Map::new();
            for key in ["path", "kind", "crs", "summary", "count"] {
                if let Some(v) = obj.get(key) {
                    out.insert(key.to_string(), v.clone());
                }
            }
            out.insert("keptOn".to_string(), json!(node));
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(|item| kept_value(item, node)).collect()),
        other => other.clone(),
    }
}

/// A node output as evidence presents it. Keeps the raw artifact fields the
/// executor uses, and adds the TypeScript-shaped `uri`, `file`, top-level
/// `geojson` and `raster` so reports, publishing and the UI see one contract.
fn evidence_output(value: &Value, node: &str, run_id: &str, step_id: &str, port: &str) -> Value {
    let mut out = value.as_object().cloned().unwrap_or_default();
    out.insert(
        "uri".to_string(),
        json!(format!("geonode://{node}/runs/{run_id}/{step_id}/{port}")),
    );
    if let Some(path) = value.get("path").cloned() {
        out.entry("file".to_string()).or_insert(path);
    }
    if let Some(geojson) = value.pointer("/preview/geojson").cloned() {
        out.entry("geojson".to_string()).or_insert(geojson);
    }
    if let Some(raster) = value.pointer("/preview/raster").cloned() {
        out.entry("raster".to_string()).or_insert(raster);
    }
    strip_internal(&Value::Object(out))
}

fn bring_back_ports(
    ports: &mut Map<String, Value>,
    node: &crate::node::Node,
    dest_dir: &std::path::Path,
) -> Result<Vec<Value>, String> {
    let mut trailer = Vec::new();
    for value in ports.values_mut() {
        bring_back_value(value, node, dest_dir, &mut trailer)?;
    }
    Ok(trailer)
}

/// Serialise reads of the same card/period so two concurrent steps cannot make
/// the node (or the local run folder) produce the same artifact file at once.
/// Reads of different cards, or of the same card for different periods, still run
/// in parallel.
fn card_read_lock(card_id: &str, task: &Value, pinned: Option<&str>) -> std::sync::Arc<std::sync::Mutex<()>> {
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex, OnceLock};
    let bbox = task.pointer("/area/value/bbox").cloned().unwrap_or(Value::Null);
    let time = task.pointer("/time/value").cloned().unwrap_or(Value::Null);
    let place = task.pointer("/area/value/place").cloned().unwrap_or(Value::Null);
    let key = format!("{card_id}|{}|{bbox}|{time}|{place}", pinned.unwrap_or(""));
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
    let map = LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    Arc::clone(
        guard
            .entry(key)
            .or_insert_with(|| Arc::new(Mutex::new(()))),
    )
}

/// Read a file of a local workspace through its connector's resource tool.
///
/// The connector computes the data on the owner's computer (or on the machine
/// that was lent the file) and returns the features/rows inline; the server
/// writes the clipped file under the run the same way it does for an upload.
fn read_workspace_card(
    card: &Value,
    task: &Value,
    checks: &mut Vec<Value>,
    run_id: &str,
) -> Result<Value, String> {
    let card_id = card.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    let node = node_of(card);
    let Some(config) = crate::node::find(&node) else {
        let detail = format!("{node} is not connected; the local workspace is not available");
        checks.push(json!({ "name": format!("read:{card_id}"), "ok": false, "detail": detail }));
        return Err(detail);
    };
    let reference = card
        .pointer("/extensions/workspace")
        .ok_or_else(|| format!("{card_id} has no workspace reference"))?;
    let resource = reference.get("resource").and_then(Value::as_str).unwrap_or("").to_string();
    let tool = reference
        .get("tool")
        .and_then(Value::as_str)
        .filter(|t| !t.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("resource.{resource}"));
    let path = reference
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or_else(|| {
            card.pointer("/discoverable/name/en")
                .and_then(Value::as_str)
                .unwrap_or(&resource)
        })
        .to_string();
    let kind = reference.get("kind").and_then(Value::as_str).unwrap_or("vector");
    let card_sha = reference.get("sha256").and_then(Value::as_str).unwrap_or("").to_string();
    let payload = json!({
        "skill": tool,
        "geocards": [resource],
        "params": {},
    });
    let outcome = node_call_with_retry(&config, payload, Some(card), checks);
    if !outcome.ok {
        let detail = outcome.error.clone().unwrap_or_else(|| format!("the node {node} refused the workspace read"));
        checks.push(json!({ "name": format!("read:{card_id}"), "ok": false, "detail": detail }));
        return Err(detail);
    }
    let outputs = outcome.result.get("outputs").cloned().unwrap_or(Value::Null);
    let raw = if outputs.get("outputs").is_some() {
        outputs.get("outputs").cloned().unwrap_or(Value::Null)
    } else {
        outputs
    };
    let raw_sha = raw
        .get("sha256")
        .and_then(Value::as_str)
        .or_else(|| outcome.result.get("sha256").and_then(Value::as_str))
        .unwrap_or("")
        .to_string();
    let data = raw.get("data").cloned().unwrap_or(Value::Null);
    let dest_dir = runs_root().join(run_id).join("read");
    std::fs::create_dir_all(&dest_dir).map_err(|e| format!("{card_id}: {e}"))?;
    let safe: String = resource
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    if kind == "table" {
        let rows = data.get("rows").and_then(Value::as_array).cloned().unwrap_or_default();
        let path_out = dest_dir.join(format!("{safe}.json"));
        std::fs::write(&path_out, serde_json::to_vec(&Value::Array(rows.clone())).map_err(|e| e.to_string())?)
            .map_err(|e| format!("{card_id}: {e}"))?;
        checks.push(json!({
            "name": format!("read:{card_id}"),
            "ok": !rows.is_empty(),
            "detail": format!("{} rows from {path} — served by {node}, a local workspace (private), sha256 {}…", rows.len(), raw_sha.chars().take(12).collect::<String>()),
        }));
        if !raw_sha.is_empty() && !card_sha.is_empty() && raw_sha != card_sha {
            checks.push(json!({
                "name": "warning:workspace.changed",
                "ok": true,
                "detail": format!("{path} changed since GeoHarness last read the workspace"),
            }));
        }
        return Ok(json!({
            "path": path_out.to_string_lossy(),
            "kind": "table",
            "json": rows,
            "summary": format!("{path}: {} rows", rows.len()),
        }));
    }
    let all = data.get("features").and_then(Value::as_array).cloned().unwrap_or_default();
    let bbox = task_bbox(task);
    let features: Vec<Value> = all
        .iter()
        .filter(|feature| {
            let Some(extent) = crate::local_adapter::feature_bbox(feature) else { return true };
            let Some([w, s, e, n]) = bbox.as_deref().and_then(|b| {
                if b.len() == 4 { Some([b[0], b[1], b[2], b[3]]) } else { None }
            }) else {
                return true;
            };
            !(extent[2] < w || extent[0] > e || extent[3] < s || extent[1] > n)
        })
        .cloned()
        .collect();
    let feature_collection = json!({ "type": "FeatureCollection", "features": features });
    let path_out = dest_dir.join(format!("{safe}.geojson"));
    std::fs::write(
        &path_out,
        serde_json::to_vec(&feature_collection).map_err(|e| e.to_string())?,
    )
    .map_err(|e| format!("{card_id}: {e}"))?;
    checks.push(json!({
        "name": format!("read:{card_id}"),
        "ok": !features.is_empty(),
        "detail": format!(
            "{} of {} features of {path} meet the request area (bbox gated) — served by {node}, a local workspace (private), sha256 {}…",
            features.len(),
            all.len(),
            raw_sha.chars().take(12).collect::<String>()
        ),
    }));
    if !raw_sha.is_empty() && !card_sha.is_empty() && raw_sha != card_sha {
        checks.push(json!({
            "name": "warning:workspace.changed",
            "ok": true,
            "detail": format!("{path} changed since GeoHarness last read the workspace; the card is updated at the next heartbeat"),
        }));
    }
    let mut value = json!({
        "path": path_out.to_string_lossy(),
        "kind": "vector",
        "crs": "EPSG:4326",
        "count": features.len(),
        "summary": format!("{path}: {} features (local workspace)", features.len()),
    });
    if features.len() <= 2000 {
        value["preview"] = json!({ "geojson": feature_collection });
    }
    Ok(value)
}

fn read_data_card(
    card: &Value,
    task: &Value,
    checks: &mut Vec<Value>,
    run_id: &str,
    pinned: Option<&str>,
    keep_on: Option<&str>,
) -> Result<Value, String> {
    let card_id = card.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    // Hold this guard through the node call and artifact fetch: a second step
    // needing the same data waits here and then reuses the complete file.
    let read_lock = card_read_lock(&card_id, task, pinned);
    let _read_guard = read_lock.lock().unwrap_or_else(|e| e.into_inner());
    if card
        .pointer("/extensions/workspace/tool")
        .and_then(Value::as_str)
        .is_some()
    {
        return read_workspace_card(card, task, checks, run_id);
    }
    let node = node_of(card);
    let Some(config) = crate::node::find(&node) else {
        checks.push(json!({
            "name": format!("read:{card_id}"), "ok": false,
            "detail": format!("{node} is not configured in this deployment"),
        }));
        return Err(format!("{card_id} is served by {node}, which is not configured"));
    };
    let skill = crate::node::skill_of(card).unwrap_or_else(|| "layer.get".to_string());
    let mut call = Map::new();
    call.insert("skill".into(), json!(skill));
    call.insert("geocards".into(), json!([crate::node::sdk_id(&card_id)]));
    if let Some(bbox) = task_bbox(task) {
        let crs = card_crs(card);
        call.insert("spatial".into(), request_spatial(&bbox, crs.as_deref()));
    }
    let mut params = Map::new();
    if let Some(period) = request_temporal(task, pinned) {
        call.insert("temporal".into(), period.clone());
        params.insert("period".into(), period);
    }
    // Match the TypeScript executor: the gazetteer key (or a country group such
    // as iso:CHN,TWN,HKG,MAC) is passed with the data read. It lets a node that
    // splits a country into several ISO units return all of them instead of
    // choosing by bbox alone.
    if let Some(place) = task.pointer("/area/value/place").and_then(Value::as_str) {
        if !place.is_empty() {
            params.insert("place".into(), json!(place));
        }
    }
    call.insert("params".into(), Value::Object(params));
    let keep = keep_on.is_some_and(|target| target == node);
    if keep {
        call.insert("keep".into(), json!(true));
    }
    let outcome = node_call_with_retry(&config, Value::Object(call), Some(card), checks);
    checks.push(json!({
        "name": format!("read:{card_id}"),
        "ok": outcome.ok,
        "detail": outcome.error.clone().unwrap_or_else(|| {
            if keep { format!("read in place on {node}") } else { format!("read from {node}") }
        }),
    }));
    if !outcome.ok {
        return Err(outcome.error.unwrap_or_else(|| format!("the node {node} refused the read")));
    }
    let mut ports = node_outputs(&outcome.result);
    if keep {
        let value = ports
            .values()
            .next()
            .cloned()
            .unwrap_or_else(|| json!({ "uri": format!("card://{card_id}"), "summary": card_id }));
        return Ok(kept_value(&value, &node));
    }
    let dest = runs_root().join(run_id).join("read");
    let trailer = bring_back_ports(&mut ports, &config, &dest)?;
    checks.extend(trailer);
    let value = ports
        .values()
        .next()
        .cloned()
        .unwrap_or_else(|| json!({ "uri": format!("card://{card_id}"), "summary": card_id }));
    Ok(value)
}

/// What movement placement decided for one step of this run. A step with no
/// entry (or an empty node) runs on its card's own node and fetches outputs as
/// usual. `in_place` holds the card ids that must be read on the step's node.
#[derive(Clone, Default)]
struct StepPlacement {
    node: String,
    planned: String,
    in_place: Vec<String>,
    kept: bool,
    released: bool,
    moves: Vec<Value>,
    needs: Vec<Value>,
    /// The mover's internal state for this step's output (node, restricted
    /// bound or summary). A step created at run time starts from these entries.
    state: Value,
    /// How many later steps read this step's output (the result-hold rule).
    consumers: usize,
    /// The project whose project-scoped approvals this run may use.
    project_id: Option<String>,
}

/// Turn the read-only placement view into per-step decisions. The move and
/// need lists are kept for evidence and for fallback steps that are replayed
/// later; the node/inPlace/hold/release flags drive execution.
fn placements_from_check(
    steps: &[Value],
    placement: &Value,
    mover_state: Option<&Value>,
    project_id: Option<&str>,
) -> std::collections::HashMap<String, StepPlacement> {
    let mut map: std::collections::HashMap<String, StepPlacement> = std::collections::HashMap::new();
    for step in steps {
        if let Some(id) = step.get("id").and_then(Value::as_str) {
            map.insert(id.to_string(), StepPlacement::default());
        }
    }
    for view in placement.get("steps").and_then(Value::as_array).into_iter().flatten() {
        let Some(step) = view.get("step").and_then(Value::as_str) else { continue };
        let entry = map.entry(step.to_string()).or_default();
        entry.node = view.get("node").and_then(Value::as_str).unwrap_or("").to_string();
        entry.planned = view.get("planned").and_then(Value::as_str).unwrap_or("").to_string();
        entry.kept = view.get("kept").and_then(Value::as_bool).unwrap_or(false);
        entry.released = view.get("released").and_then(Value::as_bool).unwrap_or(false);
        entry.in_place = view
            .get("inPlace")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|v| v.get("id").and_then(Value::as_str).map(str::to_string))
            .collect();
    }
    for mv in placement.get("moves").and_then(Value::as_array).into_iter().flatten() {
        if let Some(step) = mv.get("step").and_then(Value::as_str) {
            map.entry(step.to_string()).or_default().moves.push(mv.clone());
        }
    }
    for need in placement.get("needs").and_then(Value::as_array).into_iter().flatten() {
        if let Some(step) = need.get("step").and_then(Value::as_str) {
            map.entry(step.to_string()).or_default().needs.push(need.clone());
        }
    }
    for (id, entry) in map.iter_mut() {
        if let Some(state) = mover_state.and_then(|s| s.get(id)) {
            entry.state = state.clone();
        }
        entry.consumers = steps
            .iter()
            .filter(|s| {
                s.get("inputs").and_then(Value::as_object).map(|inputs| {
                    inputs.values().any(|r| {
                        r.as_str().map(|t| t.starts_with(&format!("step:{id}."))).unwrap_or(false)
                    })
                }).unwrap_or(false)
            })
            .count();
        entry.project_id = project_id.map(str::to_string);
    }
    map
}

/// The per-step mover state of the steps already placed, in the shape
/// `movement::check_extra` reads. Only those already executed (or pre-placed by
/// the run) are needed; a step created later has no entry yet.
fn placement_mover_state(places: &std::collections::HashMap<String, StepPlacement>) -> Value {
    let mut map = Map::new();
    for (id, placement) in places {
        if !placement.state.is_null() {
            map.insert(id.clone(), placement.state.clone());
        }
    }
    Value::Object(map)
}

/// Place a step created at run time (another source for a failed step) against
/// the mover state the run was preflighted with. The new step gets its own
/// placement (node, in-place reads, keep/release and needs); downstream steps
/// keep the placement the preflight gave them.
fn alternative_places(
    store: &Shared,
    alt_step: &Value,
    original_id: &str,
    run_id: &str,
    places: &std::collections::HashMap<String, StepPlacement>,
) -> std::collections::HashMap<String, StepPlacement> {
    let mut map = places.clone();
    let original = places.get(original_id);
    let consumers = original.map(|p| p.consumers).unwrap_or(0);
    let project_id = original.and_then(|p| p.project_id.clone());
    let state = placement_mover_state(places);
    let placement = crate::movement::check_extra(
        store,
        alt_step,
        consumers,
        project_id.as_deref(),
        &state,
    );
    // A grant this new step needs is spent by this run, exactly like one the
    // preflight used for the authored steps. If the step still cannot run, the
    // approval is not consumed.
    let blocked = placement
        .get("needs")
        .and_then(Value::as_array)
        .map(|needs| needs.iter().any(|n| n.get("kind").and_then(Value::as_str) == Some("data")))
        .unwrap_or(false);
    if !blocked {
        let _ = crate::movement::commit(store, &placement, run_id);
    }
    for (id, value) in placements_from_check(
        std::slice::from_ref(alt_step),
        &placement,
        None,
        project_id.as_deref(),
    ) {
        map.insert(id, value);
    }
    map
}

fn run_step(
    store: &Shared,
    step: &Value,
    task: &Value,
    run_id: &str,
    nodes: &[String],
    produced: &std::collections::HashMap<String, Map<String, Value>>,
    places: &std::collections::HashMap<String, StepPlacement>,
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
    let planned_node = node_of(&card);
    let placement = places.get(&step_id).cloned().unwrap_or_default();
    let node = if placement.node.is_empty() { planned_node } else { placement.node.clone() };
    // A fallback step can have a movement need the preflight deliberately did
    // not check (it was standby). When it is actually used, it stops here.
    let blocked: Vec<Value> = placement
        .needs
        .iter()
        .filter(|n| n.get("kind").and_then(Value::as_str) == Some("data"))
        .cloned()
        .collect();
    if !blocked.is_empty() {
        let movement_checks: Vec<Value> = blocked
            .iter()
            .map(|n| {
                let name = n.get("name").or_else(|| n.get("label")).or_else(|| n.get("cardId")).and_then(Value::as_str).unwrap_or("data");
                let policy = n.get("policy").and_then(Value::as_str).unwrap_or("");
                let from = n.get("from").and_then(Value::as_str).unwrap_or("?");
                let to = n.get("to").and_then(Value::as_str).unwrap_or("?");
                let why = n.get("why").and_then(Value::as_str).unwrap_or("");
                json!({
                    "name": "movement", "ok": false,
                    "detail": format!("{name} ({}): {from} → {to} — {why}", if policy == "stay" { "stays on its node" } else { "needs its owner's approval to move" }),
                })
            })
            .collect();
        return StepOutcome {
            evidence: json!({
                "stepId": step_id, "cardId": card_id, "version": version, "nodeId": "geoharness",
                "status": "failed", "startedAt": started, "finishedAt": now(),
                "checks": movement_checks, "outputs": {}, "assumptions": [], "simulated": false,
                "movement": { "needs": blocked },
                "error": format!("nothing was moved and nothing ran: {}", crate::movement::explain_needs(&blocked)),
            }),
            ok: false,
            ports: Map::new(),
        };
    }

    // What placement decided, for the evidence: where it ran, what moved and why.
    let mut movement_evidence = Map::new();
    if !placement.node.is_empty() && placement.node != placement.planned {
        movement_evidence.insert("planned".into(), json!(placement.planned));
        let names: Vec<String> = placement
            .in_place
            .iter()
            .filter_map(|id| card_by_id(store, id))
            .filter_map(|c| c.pointer("/discoverable/name/en").and_then(Value::as_str).map(str::to_string))
            .collect();
        checks.push(json!({
            "name": "movement.placed", "ok": true,
            "detail": format!(
                "ran on {node} instead of {}: {} does not leave its node, so the operator came to the data",
                placement.planned,
                if names.is_empty() { "its restricted input".to_string() } else { names.join(", ") }
            ),
        }));
    }
    if !placement.moves.is_empty() {
        let mut moves: Vec<Value> = Vec::new();
        for mv in &placement.moves {
            if mv.get("basis").and_then(Value::as_str) == Some("grant") {
                checks.push(json!({
                    "name": "movement.granted", "ok": true,
                    "detail": format!(
                        "{}: {} → {}, approved ({})",
                        mv.get("label").or_else(|| mv.get("what")).and_then(Value::as_str).unwrap_or("data"),
                        mv.get("from").and_then(Value::as_str).unwrap_or("?"),
                        mv.get("to").and_then(Value::as_str).unwrap_or("?"),
                        mv.get("grant").and_then(Value::as_str).unwrap_or("?")
                    ),
                }));
            }
            let mut clean = mv.clone();
            if let Some(obj) = clean.as_object_mut() {
                obj.remove("step");
            }
            moves.push(clean);
        }
        movement_evidence.insert("moves".into(), Value::Array(moves));
    }
    if !placement.in_place.is_empty() {
        movement_evidence.insert("inPlace".into(), json!(placement.in_place));
    }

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
                            if let Some(kept) = value.get("keptOn").and_then(Value::as_str) {
                                if kept != node {
                                    checks.push(json!({
                                        "name": "inputs:kept", "ok": false,
                                        "detail": format!("{name} is kept on {kept}, and this step runs on {node}"),
                                    }));
                                    missing.push(name.clone());
                                    continue;
                                }
                            }
                            resolved.insert(name.clone(), value);
                        }
                        None => missing.push(name.clone()),
                    }
                }
                Some(InputRef::Card(raw_id)) => {
                    let (id, pinned) = card_ref_parts(&raw_id);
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
                                    let mut artifact = ports
                                        .as_object()
                                        .and_then(|m| m.values().next().cloned())
                                        .unwrap_or_else(|| {
                                            json!({ "uri": format!("card://{id}"), "summary": id })
                                        });
                                    annotate_card_value(&referenced, &mut artifact);
                                    checks.extend(input_plausibility_checks(&referenced, &artifact));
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
                        // A data card held by a node: read it through its node
                        // so the operator gets the artifact (path, kind, preview),
                        // not a name it cannot use.
                        Some(referenced)
                            if referenced.get("type").and_then(Value::as_str) == Some("data") =>
                        {
                            let read_here = placement.in_place.iter().any(|card| card == &id);
                            let workspace_resource = read_here
                                .then(|| referenced.pointer("/extensions/workspace/resource").and_then(Value::as_str))
                                .flatten();
                            if read_here && node.starts_with("local-") {
                                if let Some(resource) = workspace_resource {
                                    let kind = referenced
                                        .pointer("/invocable/outputs/0/kind")
                                        .and_then(Value::as_str)
                                        .unwrap_or("vector");
                                    let label = referenced
                                        .pointer("/discoverable/name/en")
                                        .and_then(Value::as_str)
                                        .unwrap_or(&id);
                                    let mut artifact = json!({
                                        "local": resource, "card": id, "kind": kind, "keptOn": node,
                                        "summary": format!("{label} (read in place on {node})"),
                                    });
                                    annotate_card_value(&referenced, &mut artifact);
                                    resolved.insert(name.clone(), artifact);
                                } else {
                                    missing.push(name.clone());
                                }
                            } else {
                                let keep_on = read_here.then_some(node.as_str());
                                match read_data_card(&referenced, task, &mut checks, run_id, pinned.as_deref(), keep_on) {
                                    Ok(mut artifact) => {
                                        annotate_card_value(&referenced, &mut artifact);
                                        if !read_here {
                                            checks.extend(input_plausibility_checks(&referenced, &artifact));
                                        }
                                        resolved.insert(name.clone(), artifact);
                                    }
                                    Err(_) => missing.push(name.clone()),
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

    // A gathered loop arrives as "<port>#0", "<port>#1", …: the node gets one
    // list, in iteration order, under the base port.
    {
        let mut plain = Map::new();
        let mut lists: std::collections::BTreeMap<String, Vec<(usize, Value)>> = std::collections::BTreeMap::new();
        for (k, v) in resolved.into_iter() {
            if let Some((base, idx)) = k.rsplit_once('#').and_then(|(base, idx)| {
                idx.parse::<usize>().ok().map(|n| (base.to_string(), n))
            }) {
                lists.entry(base).or_default().push((idx, v));
            } else {
                plain.insert(k, v);
            }
        }
        for (base, mut items) in lists {
            items.sort_by_key(|(i, _)| *i);
            plain.insert(base, Value::Array(items.into_iter().map(|(_, v)| v).collect()));
        }
        resolved = plain;
    }

    // Uploads and published results are held by GeoHarness itself: read here,
    // clipped to the request area, written under the run — no node involved.
    if crate::local_adapter::is_local(&card) {
        let bbox = task_bbox(task);
        return match crate::local_adapter::read(store, &card, bbox.as_deref(), run_id) {
            Ok((ports, check)) => {
                checks.push(check);
                let mut map: Map<String, Value> = ports
                    .as_object()
                    .cloned()
                    .unwrap_or_default();
                annotate_outputs(&card, &mut map, &Map::new());
                checks.extend(plausibility_checks(&card, &map));
                StepOutcome {
                    evidence: json!({
                        "stepId": step_id, "cardId": card_id, "version": version,
                        "nodeId": "local", "status": "ok",
                        "startedAt": started, "finishedAt": now(),
                        "checks": checks, "outputs": strip_internal(&Value::Object(map.clone())),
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
    let mut payload = if card.get("type").and_then(Value::as_str) == Some("data") {
        let mut call = serde_json::Map::new();
        call.insert("skill".into(), json!(skill));
        call.insert("geocards".into(), json!([crate::node::sdk_id(&card_id)]));
        if let Some(bbox) = task_bbox(task) {
            let crs = card_crs(&card);
            call.insert("spatial".into(), request_spatial(&bbox, crs.as_deref()));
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
        let inputs = resolved
            .iter()
            .map(|(k, v)| (k.clone(), linked_value(&strip_internal(v))))
            .collect::<Map<String, Value>>();
        skill_params.insert("inputs".into(), Value::Object(inputs));
        skill_params.insert("out_dir".into(), json!(out_dir));
        json!({
            "skill": skill,
            "params": Value::Object(skill_params),
        })
    };
    if card.get("type").and_then(Value::as_str) != Some("data") {
        if placement.released {
            if let Some(params) = payload.get_mut("params").and_then(Value::as_object_mut) {
                params.insert("_release".into(), json!(true));
            }
        }
        if placement.kept {
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("keep".into(), json!(true));
            }
        }
    }
    let call = node_call_with_retry(&node_config, payload, Some(&card), &mut checks);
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
    let mut ports = node_outputs(&call.result);
    let node_kept = result_held(&call.result);
    let kept = placement.kept || node_kept;
    if kept {
        // The node keeps these files; only the path/reference comes through.
        for value in ports.values_mut() {
            *value = kept_value(value, &node);
        }
        if placement.kept && !node_kept {
            checks.push(json!({
                "name": "movement.kept", "ok": true,
                "detail": format!("the output is restricted data in another shape: left on {node}, not fetched"),
            }));
        }
        movement_evidence.insert("kept".into(), json!(true));
    } else {
        let out_dest = runs_root().join(run_id).join(&step_id);
        match bring_back_ports(&mut ports, &node_config, &out_dest) {
            Ok(trailer) => checks.extend(trailer),
            Err(error) => {
                return StepOutcome {
                    evidence: json!({
                        "stepId": step_id, "cardId": card_id, "version": version, "nodeId": node,
                        "status": "failed", "startedAt": started, "finishedAt": now(),
                        "checks": checks, "outputs": {},
                        "error": format!("bringing the result back from {node} failed: {error}"),
                    }),
                    ok: false,
                    ports: Map::new(),
                };
            }
        }
    }
    annotate_outputs(&card, &mut ports, &resolved);
    let node_checks = node_result_checks(&call.result);
    let failed_checks: Vec<&Value> = node_checks
        .iter()
        .filter(|c| c.get("ok").and_then(Value::as_bool) == Some(false))
        .collect();
    checks.extend(node_checks.clone());
    if !kept {
        checks.extend(plausibility_checks(&card, &ports));
    }
    let evidence_outputs = if kept {
        let mut withheld = Map::new();
        for (port, value) in &ports {
            let summary = value.get("summary").and_then(Value::as_str).unwrap_or(port);
            withheld.insert(
                port.clone(),
                json!({
                    "uri": format!("geonode://{node}/runs/{run_id}/{step_id}/{port}"),
                    "summary": format!("{summary} — kept on {node}"),
                    "keptOn": node,
                }),
            );
        }
        withheld
    } else if ports.is_empty() {
        let mut raw = Map::new();
        raw.insert("result".to_string(), call.result.clone());
        raw
    } else {
        ports
            .iter()
            .map(|(port, value)| {
                (
                    port.clone(),
                    evidence_output(value, &node, run_id, &step_id, port),
                )
            })
            .collect()
    };
    let ok = failed_checks.is_empty();
    let mut evidence = json!({
        "stepId": step_id, "cardId": card_id, "version": version, "nodeId": node,
        "status": if ok { "ok" } else { "failed" }, "startedAt": started, "finishedAt": now(),
        "checks": checks, "outputs": evidence_outputs,
    });
    if !movement_evidence.is_empty() {
        evidence["movement"] = Value::Object(movement_evidence);
    }
    if !ok {
        evidence["error"] = json!(failed_checks
            .iter()
            .map(|c| {
                let name = c.get("name").and_then(Value::as_str).unwrap_or("check");
                let detail = c.get("detail").and_then(Value::as_str).unwrap_or("failed");
                format!("{name}: {detail}")
            })
            .collect::<Vec<_>>()
            .join("; "));
    }
    StepOutcome { evidence, ok, ports }
}

/// Checks the node returned alongside its outputs. The GeoMCP envelope puts them
/// under `result.outputs.checks`; older shapes put them at the result root.
fn node_result_checks(result: &Value) -> Vec<Value> {
    for candidate in [
        result.get("outputs").and_then(|o| o.get("checks")),
        result.get("checks"),
        result.pointer("/outputs/outputs/checks"),
    ] {
        if let Some(list) = candidate.and_then(Value::as_array) {
            return list.clone();
        }
    }
    Vec::new()
}

fn output_feature_count(value: &Value) -> usize {
    value
        .get("preview")
        .and_then(|p| p.get("geojson"))
        .and_then(|g| g.get("features"))
        .and_then(Value::as_array)
        .map(Vec::len)
        .or_else(|| {
            value
                .get("geojson")
                .and_then(|g| g.get("features"))
                .and_then(Value::as_array)
                .map(Vec::len)
        })
        .unwrap_or(0)
}

/// Zones without data do not fail a step when they are the only failed check:
/// coverage.complete turns into a warning, provided something was produced.
fn rescue_partial(outcome: &mut StepOutcome) -> bool {
    let failed: Vec<String> = outcome
        .evidence
        .get("checks")
        .and_then(Value::as_array)
        .map(|checks| {
            checks
                .iter()
                .filter(|c| c.get("ok").and_then(Value::as_bool) == Some(false))
                .filter_map(|c| c.get("name").and_then(Value::as_str).map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    if failed.is_empty() || !failed.iter().all(|n| n == "coverage.complete") {
        return false;
    }
    if !outcome.ports.values().any(|v| output_feature_count(v) > 0) {
        return false;
    }
    if let Some(checks) = outcome.evidence.get_mut("checks").and_then(Value::as_array_mut) {
        for check in checks {
            if check.get("ok").and_then(Value::as_bool) == Some(false)
                && check.get("name").and_then(Value::as_str) == Some("coverage.complete")
            {
                check["name"] = json!("warning:coverage.empty");
                check["ok"] = json!(true);
                if let Some(detail) = check.get("detail").and_then(Value::as_str) {
                    check["detail"] = json!(format!("zones without data were left out: {detail}"));
                }
            }
        }
    }
    outcome.evidence["status"] = json!("ok");
    if let Some(obj) = outcome.evidence.as_object_mut() {
        obj.remove("error");
    }
    outcome.ok = true;
    true
}

fn fallback_is_due(fallback: &Value, outcome: &StepOutcome) -> bool {
    let when = fallback.get("when").and_then(Value::as_array).cloned().unwrap_or_default();
    let failed = !outcome.ok;
    let checks = outcome.evidence.get("checks").and_then(Value::as_array).cloned().unwrap_or_default();
    when.iter().any(|w| {
        let Some(w) = w.as_str() else { return false };
        if w == "failed" {
            return failed;
        }
        if let Some(name) = w.strip_prefix("check:") {
            return checks.iter().any(|c| {
                c.get("ok").and_then(Value::as_bool) == Some(false)
                    && c.get("name")
                        .and_then(Value::as_str)
                        .map(|n| n == name || n.starts_with(&format!("{name}:")))
                        .unwrap_or(false)
            });
        }
        false
    })
}

/// `autoAcceptance()` from the TypeScript executor: evaluate the task's declared
/// checks against the run evidence. Unknown check kinds are false, not skipped.
fn run_auto_acceptance(store: &Shared, task: &Value, evidence: &[Value]) -> Value {
    let criteria = task.get("acceptance").and_then(Value::as_array).cloned().unwrap_or_default();
    let produced: Vec<String> = evidence
        .iter()
        .flat_map(|e| {
            let card = e.get("cardId").and_then(Value::as_str).unwrap_or("");
            e.get("outputs")
                .and_then(Value::as_object)
                .map(|outputs| outputs.keys().map(|p| format!("{card}.{p}")).collect::<Vec<_>>())
                .unwrap_or_default()
        })
        .collect();
    let checks: Vec<Value> = evidence
        .iter()
        .flat_map(|e| e.get("checks").and_then(Value::as_array).cloned().unwrap_or_default())
        .collect();
    let check_named_ok = |name: &str| checks.iter().any(|c| c.get("name").and_then(Value::as_str) == Some(name) && c.get("ok").and_then(Value::as_bool) == Some(true));
    let all_named_ok = |name: &str| checks.iter().filter(|c| c.get("name").and_then(Value::as_str) == Some(name)).all(|c| c.get("ok").and_then(Value::as_bool) == Some(true));
    let card_semantic = |id: &str| -> Option<String> {
        let state = store.lock();
        state.cards.iter().find(|c| c.get("id").and_then(Value::as_str) == Some(id)).and_then(|c| {
            c.pointer("/composable/outputSemantics").and_then(Value::as_str).map(str::to_string)
        })
    };
    let mut result = Map::new();
    for criterion in criteria {
        let id = criterion.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        let check = criterion.get("check").and_then(Value::as_str).unwrap_or("");
        let (kind, arg) = check.split_once(':').unwrap_or((check, ""));
        let value = match kind {
            "output" => produced.iter().any(|p| match arg {
                "cartography.map" => p.contains("choropleth"),
                "cartography.image" => p.contains("raster-map"),
                "cartography.features" => p.contains("feature-map"),
                "report.uncertainty" => p.contains("uncertainty"),
                _ => false,
            }),
            "semantic" => evidence.iter().any(|e| {
                e.get("cardId").and_then(Value::as_str).and_then(card_semantic).as_deref() == Some(arg)
            }),
            "ratio.bounded" => check_named_ok("ratio.bounded") && all_named_ok("ratio.bounded"),
            "valueKind" => check_named_ok("mass.conserved"),
            "read" => {
                let reads: Vec<&Value> = checks.iter().filter(|c| c.get("name").and_then(Value::as_str).map(|n| n.starts_with("read:")).unwrap_or(false)).collect();
                !reads.is_empty() && reads.iter().all(|c| c.get("ok").and_then(Value::as_bool) == Some(true))
            }
            "checks" => check_named_ok(arg) && all_named_ok(arg),
            "temporal.overlap" => !checks.iter().any(|c| {
                c.get("name").and_then(Value::as_str) == Some("warning:TEMPORAL_MISMATCH")
                    && c.get("detail").and_then(Value::as_str).map(|d| d.contains("flood")).unwrap_or(false)
            }),
            _ => false,
        };
        result.insert(id, json!(value));
    }
    Value::Object(result)
}

// ── semantics and plausibility ─────────────────────────────────────────────

fn card_outputs(card: &Value) -> Vec<Value> {
    card.get("invocable")
        .and_then(|i| i.get("outputs"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn card_output_def<'a>(card: &'a Value, port: &str) -> Option<&'a Value> {
    card.get("invocable")
        .and_then(|i| i.get("outputs"))
        .and_then(Value::as_array)
        .and_then(|list| list.iter().find(|o| o.get("name").and_then(Value::as_str) == Some(port)))
}

fn annotate(value: &mut Value, semantic: Option<&str>, unit: Option<&str>) {
    let Some(obj) = value.as_object_mut() else { return };
    if let Some(semantic) = semantic {
        obj.insert("__semantic".to_string(), json!(semantic));
    }
    if let Some(unit) = unit {
        obj.insert("__unit".to_string(), json!(unit));
    }
}

fn card_value_semantic(value: &Value) -> Option<String> {
    match value {
        Value::Array(items) => items.first().and_then(card_value_semantic),
        _ => value.get("__semantic").and_then(Value::as_str).map(str::to_string),
    }
}

fn card_value_unit(value: &Value) -> Option<String> {
    match value {
        Value::Array(items) => items.first().and_then(card_value_unit),
        _ => value.get("__unit").and_then(Value::as_str).map(str::to_string),
    }
}

fn annotate_card_value(card: &Value, value: &mut Value) {
    if let Some(out) = card_outputs(card).first() {
        let semantic = out.get("semantic").and_then(Value::as_str);
        let unit = out.get("unit").and_then(Value::as_str);
        annotate(value, semantic, unit);
    }
}

/// Effective output semantics/unit: explicit, else inherited from an input port.
fn annotate_outputs(card: &Value, ports: &mut Map<String, Value>, inputs: &Map<String, Value>) {
    for (port, value) in ports.iter_mut() {
        let Some(def) = card_output_def(card, port) else { continue };
        let mut semantic = def.get("semantic").and_then(Value::as_str).map(str::to_string);
        let mut unit = def.get("unit").and_then(Value::as_str).map(str::to_string);
        if semantic.is_none() {
            if let Some(inherited) = def.pointer("/inherit/semantic").and_then(Value::as_str) {
                semantic = inputs.get(inherited).and_then(card_value_semantic);
                if unit.is_none() {
                    unit = inputs.get(inherited).and_then(card_value_unit);
                }
            }
        }
        if unit.is_none() {
            unit = value.get("unit").and_then(Value::as_str).map(str::to_string);
        }
        annotate(value, semantic.as_deref(), unit.as_deref());
    }
}

fn strip_internal(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                if k.starts_with("__") {
                    continue;
                }
                out.insert(k.clone(), strip_internal(v));
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(strip_internal).collect()),
        other => other.clone(),
    }
}

fn implausible_range(semantic: &str, unit: Option<&str>) -> Option<(Option<f64>, Option<f64>, String)> {
    let s = semantic.to_lowercase();
    let u = unit.unwrap_or("").to_lowercase();
    let percent = u.starts_with('%');
    if s == "analysis.composite_index" {
        return Some((Some(0.0), Some(1.0), "a 0–1 score".into()));
    }
    if s == "analysis.trend" {
        return percent.then(|| (Some(-100.0), None, "a decline cannot exceed 100 % of the mean per year".into()));
    }
    if s == "analysis.change" {
        return percent.then(|| (Some(-100.0), None, "a decrease cannot exceed 100 %".into()));
    }
    if s == "analysis.rate_per_population" {
        return Some((Some(0.0), None, "a rate per population is never negative".into()));
    }
    if s.contains("temperature") || s.ends_with(".sst") || s.contains("sea_surface") {
        let kelvin = u.contains("kelvin") || u.split_whitespace().any(|w| w == "k");
        return if kelvin {
            Some((Some(180.0), Some(340.0), "near-surface temperature in K".into()))
        } else {
            Some((Some(-95.0), Some(65.0), "near-surface temperature in °C".into()))
        };
    }
    if s.contains("elevation") || s.ends_with(".dem") || s.contains("terrain.height") {
        return Some((Some(-11000.0), Some(9000.0), "Earth surface elevation in m".into()));
    }
    if s.contains("precipitation") || s.contains("rainfall") {
        return Some((Some(0.0), Some(30000.0), "precipitation is never negative".into()));
    }
    if s.contains("life_expectancy") {
        return Some((Some(15.0), Some(100.0), "life expectancy in years".into()));
    }
    if s.contains("gdp_growth") || s.contains("growth_rate") {
        return Some((Some(-100.0), Some(300.0), "an annual growth rate in %".into()));
    }
    if s.contains("gini") {
        return Some((Some(0.0), Some(100.0), "the Gini index is 0–100".into()));
    }
    if ["_share", "_rate", "literacy", "internet_use", "basic_water", "electricity_access", "coverage"]
        .iter()
        .any(|suffix| s.ends_with(suffix))
    {
        return if u == "%" {
            Some((Some(0.0), Some(100.0), "a percentage".into()))
        } else if u.contains("ratio") || u.contains("fraction") || u.contains("0.1") || u.contains("0–1") || u.contains("0-1") {
            Some((Some(0.0), Some(1.0), "a fraction".into()))
        } else {
            Some((Some(0.0), None, "a share is never negative".into()))
        };
    }
    if s.contains("density")
        || s.ends_with(".count")
        || s.ends_with(".total")
        || s.starts_with("population.")
        || s.starts_with("facility.")
        || s.contains("per_capita")
        || ["physicians", "hospital_beds", "mortality", "expenditure", "energy.use", "co2", "pm25", "emissions"]
            .iter()
            .any(|k| s.contains(k))
    {
        return Some((Some(0.0), None, "never negative".into()));
    }
    None
}

fn numeric_output_values(value: &Value) -> Vec<f64> {
    let mut features: Option<Vec<Value>> = None;
    for candidate in [
        value.pointer("/preview/geojson/features"),
        value.pointer("/geojson/features"),
    ] {
        if let Some(list) = candidate.and_then(Value::as_array) {
            features = Some(list.clone());
            break;
        }
    }
    if features.is_none() {
        if let Some(path) = value.get("path").and_then(Value::as_str) {
            if (path.ends_with(".geojson") || path.ends_with(".json"))
                && std::fs::metadata(path).map(|m| m.len() < 40_000_000).unwrap_or(false)
            {
                if let Ok(text) = std::fs::read_to_string(path) {
                    if let Ok(parsed) = serde_json::from_str::<Value>(&text) {
                        features = parsed.get("features").and_then(Value::as_array).cloned();
                    }
                }
            }
        }
    }
    features
        .unwrap_or_default()
        .iter()
        .filter_map(|f| f.pointer("/properties/value").and_then(Value::as_f64))
        .collect()
}

fn plausibility_checks(card: &Value, ports: &Map<String, Value>) -> Vec<Value> {
    let mut out = Vec::new();
    for (port, value) in ports {
        let Some(def) = card_output_def(card, port) else { continue };
        if def.get("kind").and_then(Value::as_str) != Some("vector") {
            continue;
        }
        let semantic = card_value_semantic(value);
        let unit = card_value_unit(value);
        let Some((min, max, why)) = semantic.as_deref().and_then(|s| implausible_range(s, unit.as_deref())) else { continue };
        let vals = numeric_output_values(value);
        if vals.is_empty() {
            continue;
        }
        let span = format!("{} … {}", min.map(|m| m.to_string()).unwrap_or_else(|| "−∞".into()), max.map(|m| m.to_string()).unwrap_or_else(|| "∞".into()));
        let bad: Vec<f64> = vals
            .iter()
            .copied()
            .filter(|v| min.map(|m| *v < m).unwrap_or(false) || max.map(|m| *v > m).unwrap_or(false))
            .collect();
        let ok = bad.is_empty();
        out.push(json!({
            "name": "range.plausible",
            "ok": ok,
            "detail": if ok {
                format!("{}: {} values within {} ({})", port, vals.len(), span, why)
            } else {
                format!(
                    "{}: {} of {} values outside {} ({}), e.g. {}: likely a unit, no-data or join error",
                    port, bad.len(), vals.len(), span, why,
                    bad.iter().take(3).map(|v| v.to_string()).collect::<Vec<_>>().join(", ")
                )
            },
        }));
    }
    out
}

/// A data card read as an operator input is also a value the task accepts on;
/// check its vector values against the same physical bounds as a data step's.
fn input_plausibility_checks(card: &Value, artifact: &Value) -> Vec<Value> {
    let outputs = card_outputs(card);
    let Some(out) = outputs.first() else { return Vec::new() };
    let Some(port) = out.get("name").and_then(Value::as_str) else { return Vec::new() };
    let mut map = Map::new();
    map.insert(port.to_string(), artifact.clone());
    plausibility_checks(card, &map)
}

/// Transient GeoMCP/transport failures worth another request (the TypeScript
/// retry policy's intent: not the request itself, only "not now").
fn retryable_node_error(error: &str) -> bool {
    let e = error.to_lowercase();
    [
        "timeout", "timed out", "etimedout", "econnreset", "econnrefused", "epipe", "eai_again",
        "socket hang up", "fetch failed", "network", "temporarily", "unavailable", "overloaded",
        "too many requests", "rate limit", "gateway", "try again", "server disconnected",
        "resource temporarily unavailable", "http 429", "http 500", "http 502", "http 503", "http 504",
    ]
    .iter()
    .any(|needle| e.contains(needle))
}

/// Run one node call with the card's wait limit and retry policy. Retry attempts
/// are recorded as evidence checks, as `nodeCall` does in the TypeScript executor.
fn node_call_with_retry(
    node: &crate::node::Node,
    params: Value,
    card: Option<&Value>,
    checks: &mut Vec<Value>,
) -> crate::node::CallResult {
    let policy = card.and_then(|c| c.get("invocable"));
    let retries = policy
        .and_then(|p| p.get("retries"))
        .and_then(Value::as_u64)
        .unwrap_or(2)
        .min(5);
    let timeout = policy
        .and_then(|p| p.get("timeoutS"))
        .and_then(Value::as_u64)
        .unwrap_or(600)
        .max(1);
    let base: u64 = std::env::var("GH_RETRY_BASE_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(2000);
    let mut attempt = 1u64;
    loop {
        let result = crate::node::execute_run(node, params.clone(), timeout);
        if let Some(job) = &result.job {
            checks.push(json!({
                "name": "job",
                "ok": true,
                "detail": format!(
                    "ran as job {} on {} for {:.1} s ({} status call{}; no connection held open)",
                    job.get("id").and_then(Value::as_str).unwrap_or("?"),
                    node.id,
                    job.get("elapsedS").and_then(Value::as_f64).unwrap_or(0.0),
                    job.get("polls").and_then(Value::as_u64).unwrap_or(0),
                    if job.get("polls").and_then(Value::as_u64).unwrap_or(0) == 1 { "" } else { "s" },
                ),
            }));
        }
        if result.ok || attempt > retries {
            return result;
        }
        let error = result.error.unwrap_or_default();
        if !retryable_node_error(&error) {
            return crate::node::CallResult { error: Some(error), ..result };
        }
        let wait = base.saturating_mul(1u64 << (attempt - 1).min(4));
        checks.push(json!({
            "name": "retry",
            "ok": true,
            "detail": format!(
                "{}: attempt {} failed ({}); retried after {:.1} s",
                card.and_then(|c| c.get("id")).and_then(Value::as_str).unwrap_or(""),
                attempt,
                error.chars().take(200).collect::<String>(),
                wait as f64 / 1000.0
            ),
        }));
        std::thread::sleep(std::time::Duration::from_millis(wait));
        attempt += 1;
    }
}

fn step_deps(step: &Value) -> Vec<String> {
    step.get("inputs")
        .and_then(Value::as_object)
        .map(|inputs| {
            inputs
                .values()
                .filter_map(Value::as_str)
                .filter_map(|r| match parse_ref(r) {
                    Some(InputRef::Step { step, .. }) => Some(step),
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default()
}

fn dependency_closure(
    seeds: &[String],
    deps: &std::collections::HashMap<String, Vec<String>>,
) -> std::collections::HashSet<String> {
    let mut acc = std::collections::HashSet::new();
    let mut stack: Vec<String> = seeds.to_vec();
    while let Some(id) = stack.pop() {
        if !acc.insert(id.clone()) {
            continue;
        }
        for dep in deps.get(&id).into_iter().flatten() {
            if !acc.contains(dep) {
                stack.push(dep.clone());
            }
        }
    }
    acc
}

/// Fallback steps are standby until the step they back up fails. The standby set
/// is everything not needed to produce a terminal output: fallback steps and
/// steps only they depend on. Mirrors the TypeScript executor's needed/standby
/// split.
fn standby_steps(
    ordered: &[String],
    deps: &std::collections::HashMap<String, Vec<String>>,
    fallbacks: &std::collections::HashMap<String, Value>,
) -> std::collections::HashSet<String> {
    let uses: std::collections::HashSet<String> = fallbacks
        .values()
        .filter_map(|f| f.get("use").and_then(Value::as_str).map(str::to_string))
        .collect();
    let consumed: std::collections::HashSet<String> = deps.values().flatten().cloned().collect();
    let terminals: Vec<String> = ordered
        .iter()
        .filter(|id| !consumed.contains(*id) && !uses.contains(*id))
        .cloned()
        .collect();
    let needed = dependency_closure(&terminals, deps);
    ordered
        .iter()
        .filter(|id| !needed.contains(*id))
        .cloned()
        .collect()
}

/// Run a batch of steps concurrently. They are one dependency level of a DAG, so
/// each worker can resolve its inputs from the immutable `produced` snapshot.
fn run_steps_parallel(
    store: Shared,
    task: Value,
    run_id: String,
    nodes: Vec<String>,
    steps: Vec<Value>,
    produced: std::collections::HashMap<String, Map<String, Value>>,
    workers: usize,
    places: std::sync::Arc<std::collections::HashMap<String, StepPlacement>>,
) -> (std::collections::HashMap<String, StepOutcome>, usize) {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    let queue = Arc::new(Mutex::new(steps.into_iter().collect::<std::collections::VecDeque<_>>()));
    let results = Arc::new(Mutex::new(Vec::<(String, StepOutcome)>::new()));
    let active = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let worker_count = workers.min(queue.lock().map(|q| q.len()).unwrap_or(0)).max(1);

    std::thread::scope(|scope| {
        for _ in 0..worker_count {
            let queue = Arc::clone(&queue);
            let results = Arc::clone(&results);
            let active = Arc::clone(&active);
            let peak = Arc::clone(&peak);
            let store = store.clone();
            let task = task.clone();
            let run_id = run_id.clone();
            let nodes = nodes.clone();
            let produced = produced.clone();
            let places = places.clone();
            scope.spawn(move || loop {
                let next = {
                    let mut q = queue.lock().unwrap_or_else(|e| e.into_inner());
                    q.pop_front()
                };
                let Some(step) = next else { break };
                let id = step.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                let now = active.fetch_add(1, Ordering::Relaxed) + 1;
                peak.fetch_max(now, Ordering::Relaxed);
                let outcome = run_step(&store, &step, &task, &run_id, &nodes, &produced, places.as_ref());
                active.fetch_sub(1, Ordering::Relaxed);
                results.lock().unwrap_or_else(|e| e.into_inner()).push((id, outcome));
            });
        }
    });

    let mut map = std::collections::HashMap::new();
    let collected = {
        let mut guard = results.lock().unwrap_or_else(|e| e.into_inner());
        std::mem::take(&mut *guard)
    };
    for (id, outcome) in collected {
        map.insert(id, outcome);
    }
    (map, peak.load(Ordering::Relaxed))
}

/// Dependency levels for the ordered steps. `None` means the graph is not a
/// complete DAG over these steps (a cycle or a dependency outside the set).
fn wave_levels(
    ordered: &[String],
    deps: &std::collections::HashMap<String, Vec<String>>,
) -> Option<Vec<Vec<String>>> {
    use std::collections::{BTreeMap, HashMap, HashSet};
    let present: HashSet<&str> = ordered.iter().map(String::as_str).collect();
    for id in ordered {
        for dep in deps.get(id).into_iter().flatten() {
            if !present.contains(dep.as_str()) {
                return None;
            }
        }
    }
    let mut level: HashMap<String, usize> = HashMap::new();
    loop {
        let mut progressed = false;
        for id in ordered {
            if level.contains_key(id) {
                continue;
            }
            let ready = deps
                .get(id)
                .map(|deps| deps.iter().all(|d| level.contains_key(d)))
                .unwrap_or(true);
            if ready {
                let lvl = deps
                    .get(id)
                    .into_iter()
                    .flatten()
                    .filter_map(|d| level.get(d).copied())
                    .max()
                    .map(|l| l + 1)
                    .unwrap_or(0);
                level.insert(id.clone(), lvl);
                progressed = true;
            }
        }
        if !progressed {
            break;
        }
    }
    if level.len() != ordered.len() {
        return None;
    }
    let mut groups: BTreeMap<usize, Vec<String>> = BTreeMap::new();
    for id in ordered {
        groups.entry(level[id]).or_default().push(id.clone());
    }
    Some(groups.into_values().collect())
}

/// Run the steps a triggered fallback needs, dependency level by dependency
/// level, so independent standby inputs are prepared concurrently. Steps that
/// already ran or were produced by the main plan are skipped. This mirrors the
/// plan-level scheduler for the fallback closure.
#[allow(clippy::too_many_arguments)]
fn run_needed_steps(
    store: &Shared,
    task: &Value,
    run_id: &str,
    nodes: &[String],
    by_id: &std::collections::HashMap<String, Value>,
    ordered: &[String],
    deps: &std::collections::HashMap<String, Vec<String>>,
    need: &std::collections::HashSet<String>,
    exclude: Option<&str>,
    produced: &mut std::collections::HashMap<String, Map<String, Value>>,
    executed: &mut std::collections::HashSet<String>,
    evidence: &mut Vec<Value>,
    parallel: usize,
    places: std::sync::Arc<std::collections::HashMap<String, StepPlacement>>,
) -> usize {
    use std::collections::{HashMap, HashSet};
    let pending: Vec<String> = ordered
        .iter()
        .filter(|id| {
            need.contains(*id)
                && Some(id.as_str()) != exclude
                && !executed.contains(*id)
                && !produced.contains_key(*id)
        })
        .cloned()
        .collect();
    if pending.is_empty() {
        return 1;
    }
    let pending_set: HashSet<&str> = pending.iter().map(String::as_str).collect();
    let mut local_deps: HashMap<String, Vec<String>> = HashMap::new();
    for id in &pending {
        let ds: Vec<String> = deps
            .get(id)
            .into_iter()
            .flatten()
            .filter(|dep| pending_set.contains(dep.as_str()))
            .cloned()
            .collect();
        local_deps.insert(id.clone(), ds);
    }
    let levels = match wave_levels(&pending, &local_deps) {
        Some(levels) => levels,
        None => return 1,
    };
    let mut peak = 1usize;
    for level in levels {
        let steps: Vec<Value> = level
            .iter()
            .filter_map(|id| by_id.get(id).cloned())
            .collect();
        if steps.is_empty() {
            continue;
        }
        let (mut outcomes, level_peak) = if parallel > 1 && steps.len() > 1 {
            run_steps_parallel(
                store.clone(),
                task.clone(),
                run_id.to_string(),
                nodes.to_vec(),
                steps,
                produced.clone(),
                parallel,
                places.clone(),
            )
        } else {
            let mut outcomes = HashMap::new();
            for step in steps {
                let id = step.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                outcomes.insert(id, run_step(store, &step, task, run_id, nodes, produced, places.as_ref()));
            }
            (outcomes, 1)
        };
        peak = peak.max(level_peak);
        for id in &level {
            if executed.contains(id) {
                continue;
            }
            let Some(outcome) = outcomes.remove(id) else { continue };
            if outcome.ok {
                produced.insert(id.clone(), outcome.ports.clone());
            }
            executed.insert(id.clone());
            evidence.push(outcome.evidence);
        }
    }
    peak
}

/// Every workspace-private card in the plan is usable by this user. A plan that
/// fails this check stays on the guarded sequential path, where each workspace
/// step can fail with its own evidence instead of being prefetched or run in a
/// batch without checking the loan.
fn all_workspaces_usable(
    store: &Shared,
    by_id: &std::collections::HashMap<String, Value>,
    ordered: &[String],
    user: &gh_core::User,
) -> bool {
    for id in ordered {
        let Some(card) = by_id
            .get(id)
            .and_then(|step| step.get("cardId"))
            .and_then(Value::as_str)
            .and_then(|card_id| card_by_id(store, card_id))
        else {
            continue;
        };
        if let Some(workspace) = card.pointer("/extensions/workspace") {
            let Some(workspace_id) = workspace.get("id").and_then(Value::as_str) else {
                return false;
            };
            if !crate::workspaces::may_use(store, workspace_id, user) {
                return false;
            }
        }
    }
    true
}

/// Execute a plan level by level, running every ready primary step in a level
/// concurrently. Fallback chains are still handled inline by the master (with
/// their standby steps), and dependency levels include the primary steps a
/// fallback also needs, so the fallback finds them resolved before it runs.
fn run_wave_plan(
    store: &Shared,
    task: &Value,
    run_id: &str,
    nodes: &[String],
    plan: &Value,
    by_id: &std::collections::HashMap<String, Value>,
    ordered: &[String],
    deps: &std::collections::HashMap<String, Vec<String>>,
    fallbacks: &std::collections::HashMap<String, Value>,
    standby: &std::collections::HashSet<String>,
    fallback_uses: &std::collections::HashSet<String>,
    rank: &mut std::collections::HashMap<String, f64>,
    parallel: usize,
    workspace_allowed: bool,
    places: std::sync::Arc<std::collections::HashMap<String, StepPlacement>>,
) -> Option<(Vec<Value>, bool, usize, std::collections::HashSet<String>)> {
    // A workspace-private card whose loan was not verified stays on the guarded
    // sequential path, where its step can carry the specific refusal evidence.
    if !workspace_allowed {
        return None;
    }

    let primary_set: std::collections::HashSet<String> = ordered
        .iter()
        .filter(|id| !standby.contains(*id))
        .cloned()
        .collect();
    let primary_ordered: Vec<String> = ordered
        .iter()
        .filter(|id| primary_set.contains(*id))
        .cloned()
        .collect();
    let mut sched_deps: std::collections::HashMap<String, Vec<String>> =
        std::collections::HashMap::new();
    for id in &primary_ordered {
        let mut ds: Vec<String> = Vec::new();
        for dep in deps.get(id).into_iter().flatten() {
            if !primary_set.contains(dep) {
                return None;
            }
            ds.push(dep.clone());
        }
        if let Some(f) = fallbacks.get(id) {
            if let Some(use_id) = f.get("use").and_then(Value::as_str) {
                for sid in dependency_closure(&[use_id.to_string()], deps) {
                    if primary_set.contains(&sid) && sid != *id {
                        ds.push(sid);
                    }
                }
            }
        }
        ds.sort();
        ds.dedup();
        sched_deps.insert(id.clone(), ds);
    }
    let levels = wave_levels(&primary_ordered, &sched_deps)?;
    let loop_prefixes: Vec<String> = plan
        .get("groups")
        .and_then(Value::as_array)
        .map(|groups| {
            groups
                .iter()
                .filter_map(|g| g.get("steps").and_then(Value::as_array))
                .flat_map(|steps| steps.iter())
                .filter_map(Value::as_str)
                .map(|s| format!("{s}-"))
                .collect()
        })
        .unwrap_or_default();
    let in_loop = |id: &str| loop_prefixes.iter().any(|prefix| id.starts_with(prefix));

    let mut produced: std::collections::HashMap<String, Map<String, Value>> =
        std::collections::HashMap::new();
    let mut evidence: Vec<Value> = Vec::new();
    let mut executed: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut failed = false;
    let mut parallel_peak = 1usize;

    for level in levels {
        let steps: Vec<Value> = level
            .iter()
            .filter_map(|id| by_id.get(id).cloned())
            .collect();
        let (mut outcomes, peak) = if parallel > 1 && steps.len() > 1 {
            run_steps_parallel(
                store.clone(),
                task.clone(),
                run_id.to_string(),
                nodes.to_vec(),
                steps,
                produced.clone(),
                parallel,
                places.clone(),
            )
        } else {
            let mut outcomes = std::collections::HashMap::new();
            for step in steps {
                let id = step.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                outcomes.insert(id, run_step(store, &step, task, run_id, nodes, &produced, places.as_ref()));
            }
            (outcomes, 1)
        };
        parallel_peak = parallel_peak.max(peak);
        for id in &level {
            if executed.contains(id) {
                continue;
            }
            let Some(step) = by_id.get(id) else { continue };
            let Some(mut outcome) = outcomes.remove(id) else { continue };
            let mut replaced_by: Option<String> = None;
            if let Some(f) = fallbacks.get(id) {
                if fallback_is_due(f, &outcome) {
                    if let Some(use_id) = f.get("use").and_then(Value::as_str).map(str::to_string) {
                        let need = dependency_closure(&[use_id.clone()], deps);
                        let chain_peak = run_needed_steps(
                            store,
                            task,
                            run_id,
                            nodes,
                            by_id,
                            ordered,
                            deps,
                            &need,
                            Some(id),
                            &mut produced,
                            &mut executed,
                            &mut evidence,
                            parallel,
                            places.clone(),
                        );
                        parallel_peak = parallel_peak.max(chain_peak);
                        if produced.contains_key(&use_id) {
                            replaced_by = Some(use_id.clone());
                        }
                    }
                }
            }
            if replaced_by.is_none()
                && !outcome.ok
                && !fallbacks.contains_key(id)
                && !fallback_uses.contains(id)
                && !in_loop(id)
            {
                let mut avoid: Vec<String> = Vec::new();
                if let Some(inputs) = step.get("inputs").and_then(Value::as_object) {
                    for reference in inputs.values().filter_map(Value::as_str) {
                        if let Some(rest) = reference.strip_prefix("card:") {
                            if !rest.contains('@') {
                                avoid.push(rest.to_string());
                            }
                        }
                    }
                }
                if let Some(alt_base) = crate::planner::runtime_alternative_step(store, step, task, &avoid) {
                    let mut k = 1u64;
                    let mut alt_id = format!("{id}r{k}");
                    while by_id.contains_key(&alt_id)
                        || evidence.iter().any(|e| e.get("stepId").and_then(Value::as_str) == Some(alt_id.as_str()))
                    {
                        k += 1;
                        alt_id = format!("{id}r{k}");
                    }
                    let mut alt_step = alt_base;
                    alt_step["id"] = json!(alt_id);
                    let alt_places = alternative_places(store, &alt_step, id, run_id, places.as_ref());
                    let alt_outcome = run_step(store, &alt_step, task, run_id, nodes, &produced, &alt_places);
                    rank.insert(alt_id.clone(), rank.get(id).copied().unwrap_or(0.0) + 0.5);
                    if alt_outcome.ok {
                        produced.insert(alt_id.clone(), alt_outcome.ports.clone());
                        produced.insert(id.clone(), alt_outcome.ports.clone());
                        outcome.evidence["replacedBy"] = json!(alt_id);
                        replaced_by = Some(alt_id.clone());
                    } else if let Some(error) = alt_outcome.evidence.get("error").and_then(Value::as_str) {
                        let previous = outcome.evidence.get("error").and_then(Value::as_str).unwrap_or("");
                        outcome.evidence["error"] =
                            json!(format!("{previous}; runtime replan {alt_id} failed: {error}"));
                    }
                    evidence.push(alt_outcome.evidence);
                }
            }
            if replaced_by.is_none() {
                rescue_partial(&mut outcome);
            }
            if let Some(use_id) = &replaced_by {
                if let Some(ports) = produced.get(use_id).cloned() {
                    produced.insert(id.clone(), ports);
                }
                outcome.evidence["replacedBy"] = json!(use_id);
                evidence.push(outcome.evidence);
            } else if outcome.ok {
                produced.insert(id.clone(), outcome.ports.clone());
                evidence.push(outcome.evidence);
            } else {
                failed = true;
                evidence.push(outcome.evidence);
            }
            executed.insert(id.clone());
        }
    }
    Some((evidence, failed, parallel_peak, executed))
}

fn prefetch_root_steps(
    store: Shared,
    task: Value,
    run_id: String,
    nodes: Vec<String>,
    steps: Vec<Value>,
    workers: usize,
    places: std::sync::Arc<std::collections::HashMap<String, StepPlacement>>,
) -> (std::collections::HashMap<String, StepOutcome>, usize) {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    let queue = Arc::new(Mutex::new(steps.into_iter().collect::<std::collections::VecDeque<_>>()));
    let results = Arc::new(Mutex::new(Vec::<(String, StepOutcome)>::new()));
    let active = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let worker_count = workers.min(queue.lock().map(|q| q.len()).unwrap_or(0)).max(1);

    std::thread::scope(|scope| {
        for _ in 0..worker_count {
            let queue = Arc::clone(&queue);
            let results = Arc::clone(&results);
            let active = Arc::clone(&active);
            let peak = Arc::clone(&peak);
            let store = store.clone();
            let task = task.clone();
            let run_id = run_id.clone();
            let nodes = nodes.clone();
            let places = places.clone();
            scope.spawn(move || {
                loop {
                    let next = {
                        let mut q = queue.lock().unwrap_or_else(|e| e.into_inner());
                        q.pop_front()
                    };
                    let Some(step) = next else { break };
                    let id = step.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                    let now = active.fetch_add(1, Ordering::Relaxed) + 1;
                    peak.fetch_max(now, Ordering::Relaxed);
                    // A root step has no step inputs, so it never needs the
                    // results map; an empty map keeps this independent of order.
                    let produced: std::collections::HashMap<String, Map<String, Value>> =
                        std::collections::HashMap::new();
                    let outcome = run_step(&store, &step, &task, &run_id, &nodes, &produced, places.as_ref());
                    active.fetch_sub(1, Ordering::Relaxed);
                    results.lock().unwrap_or_else(|e| e.into_inner()).push((id, outcome));
                }
            });
        }
    });

    let mut map = std::collections::HashMap::new();
    let collected = {
        let mut guard = results.lock().unwrap_or_else(|e| e.into_inner());
        std::mem::take(&mut *guard)
    };
    for (id, outcome) in collected {
        map.insert(id, outcome);
    }
    (map, peak.load(Ordering::Relaxed))
}

/// `executePlan()`: run every step, then record the run.
/// Save a run together with its plan and task, as the end of an execution and a
/// movement preflight refusal both do. Each is inserted once.
fn save_run_records(store: &Shared, plan: &Value, task: &Value, run: &Value) -> Result<(), String> {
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
    store.save(&state).map_err(|e| e.to_string())
}

/// A movement preflight that needs data to cross a boundary no policy allows:
/// nothing runs and the evidence says which data step stopped it.
#[allow(clippy::too_many_arguments)]
fn movement_failure(
    store: &Shared,
    plan: &Value,
    task: &Value,
    user: &gh_core::User,
    project: &gh_core::Project,
    session: Option<&str>,
    run_id: &str,
    started: &str,
    began: std::time::Instant,
    ordered: &[String],
    steps: &[Value],
    standby: &std::collections::HashSet<String>,
    needs: &[Value],
) -> Result<Value, String> {
    let mut blocked: Vec<Value> = Vec::new();
    for need in needs {
        if need.get("kind").and_then(Value::as_str) != Some("data") {
            continue;
        }
        let step = need.get("step").and_then(Value::as_str).unwrap_or("");
        if standby.contains(step) {
            continue;
        }
        blocked.push(need.clone());
    }
    if blocked.is_empty() {
        return Err("movement preflight called without a blocking need".into());
    }
    let mut evidence: Vec<Value> = Vec::new();
    for step in ordered {
        let mine: Vec<Value> = blocked
            .iter()
            .filter(|n| n.get("step").and_then(Value::as_str) == Some(step.as_str()))
            .cloned()
            .collect();
        if mine.is_empty() {
            continue;
        }
        let card_id = steps
            .iter()
            .find(|s| s.get("id").and_then(Value::as_str) == Some(step.as_str()))
            .and_then(|s| s.get("cardId"))
            .cloned()
            .unwrap_or(Value::Null);
        let checks: Vec<Value> = mine
            .iter()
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
                json!({
                    "name": "movement",
                    "ok": false,
                    "detail": format!(
                        "{name} ({}): {from} → {to} — {why}",
                        if policy == "stay" { "stays on its node" } else { "needs its owner's approval to move" }
                    ),
                })
            })
            .collect();
        evidence.push(json!({
            "stepId": step,
            "cardId": card_id,
            "version": "",
            "nodeId": "geoharness",
            "status": "failed",
            "startedAt": started,
            "finishedAt": gh_core::now_iso(),
            "checks": checks,
            "outputs": {},
            "assumptions": [],
            "simulated": false,
            "movement": { "needs": mine },
            "error": format!("nothing was moved and nothing ran: {}", crate::movement::explain_needs(&mine)),
        }));
    }
    let wall_ms = began.elapsed().as_millis() as u64;
    let run = json!({
        "id": run_id,
        "taskId": task.get("id"),
        "planId": plan.get("id"),
        "status": "failed",
        "evidence": evidence,
        "acceptance": {},
        "failure": "missing_resource",
        "timing": { "wallMs": wall_ms, "workMs": wall_ms, "criticalPath": ordered, "criticalMs": wall_ms, "parallel": 1 },
        "userId": user.id,
        "projectId": project.id,
        "sessionId": session,
        "createdAt": started,
        "finishedAt": gh_core::now_iso(),
    });
    save_run_records(store, plan, task, &run)?;
    Ok(run)
}

pub fn execute_plan(
    store: &Shared,
    plan: &Value,
    task: &Value,
    user: &gh_core::User,
    project: &gh_core::Project,
    session: Option<&str>,
) -> Result<Value, String> {
    // Workflow cards and loops run expanded: the flat steps are what the executor walks.
    let steps = expand_plan_with(plan, Some(store))?;
    let ordered = order(&steps)?;
    let run_id = gh_core::new_id("run");
    let nodes = registered_nodes(store);
    let started = now();
    let began = std::time::Instant::now();

    let by_id: std::collections::HashMap<String, Value> = steps
        .iter()
        .filter_map(|s| s.get("id").and_then(Value::as_str).map(|id| (id.to_string(), s.clone())))
        .collect();
    let deps: std::collections::HashMap<String, Vec<String>> = ordered
        .iter()
        .filter_map(|id| by_id.get(id).map(|s| (id.clone(), step_deps(s))))
        .collect();
    let fallbacks: std::collections::HashMap<String, Value> = plan
        .get("fallbacks")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|f| {
                    f.get("step")
                        .and_then(Value::as_str)
                        .map(|id| (id.to_string(), f.clone()))
                })
                .collect()
        })
        .unwrap_or_default();
    let standby = standby_steps(&ordered, &deps, &fallbacks);
    let fallback_uses: std::collections::HashSet<String> = fallbacks
        .values()
        .filter_map(|f| f.get("use").and_then(Value::as_str).map(str::to_string))
        .collect();
    let loop_prefixes: Vec<String> = plan
        .get("groups")
        .and_then(Value::as_array)
        .map(|groups| {
            groups
                .iter()
                .filter_map(|g| g.get("steps").and_then(Value::as_array))
                .flat_map(|steps| steps.iter())
                .filter_map(Value::as_str)
                .map(|s| format!("{s}-"))
                .collect()
        })
        .unwrap_or_default();
    let in_loop = |id: &str| loop_prefixes.iter().any(|prefix| id.starts_with(prefix));
    let mut rank: std::collections::HashMap<String, f64> =
        ordered.iter().enumerate().map(|(i, id)| (id.clone(), i as f64)).collect();

    let mut produced: std::collections::HashMap<String, Map<String, Value>> =
        std::collections::HashMap::new();
    let mut evidence: Vec<Value> = Vec::new();
    let mut executed: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut failed = false;

    let parallel = std::env::var("GH_RUN_PARALLEL")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(6)
        .clamp(1, 32);
    let mut parallel_peak = 1usize;
    let workspace_allowed = all_workspaces_usable(store, &by_id, &ordered, user);
    // Movement preflight: every active step is placed against the expanded run
    // graph (the same step set the reference server checks). If an active step
    // needs restricted data across a boundary with no grant, nothing runs. A
    // pass records the approvals the placement relied on, spending a `once`.
    let (placement, mover_state) =
        crate::movement::check_with_state(store, &json!({ "steps": steps.clone() }), Some(project.id.as_str()), user);
    if let Some(needs) = placement.get("needs").and_then(Value::as_array) {
        if needs.iter().any(|n| {
            n.get("kind").and_then(Value::as_str) == Some("data")
                && !standby.contains(n.get("step").and_then(Value::as_str).unwrap_or(""))
        }) {
            return movement_failure(
                store, plan, task, user, project, session, &run_id, &started, began, &ordered, &steps, &standby, needs,
            );
        }
    }
    crate::movement::commit(store, &placement, &run_id)?;
    let places = std::sync::Arc::new(placements_from_check(&steps, &placement, Some(&mover_state), Some(project.id.as_str())));
    let wave = run_wave_plan(
        store,
        task,
        &run_id,
        &nodes,
        plan,
        &by_id,
        &ordered,
        &deps,
        &fallbacks,
        &standby,
        &fallback_uses,
        &mut rank,
        parallel,
        workspace_allowed,
        places.clone(),
    );
    if let Some((wave_evidence, wave_failed, wave_peak, wave_executed)) = wave {
        evidence = wave_evidence;
        failed = wave_failed;
        parallel_peak = wave_peak;
        executed = wave_executed;
    } else {
    // Roots of the plan (steps with no step inputs) can be read while another
    // root is still running. A root needed by a fallback chain is left to the
    // sequential path below: the fallback expects to produce it itself if the
    // main path did not.
    let fallback_need: std::collections::HashSet<String> = fallbacks
        .values()
        .filter_map(|f| f.get("use").and_then(Value::as_str))
        .flat_map(|use_id| dependency_closure(&[use_id.to_string()], &deps))
        .collect();
    let root_steps: Vec<Value> = ordered
        .iter()
        .filter(|id| {
            !standby.contains(*id)
                && deps.get(*id).map(Vec::is_empty).unwrap_or(true)
                && !fallback_need.contains(*id)
        })
        .filter_map(|id| {
            let step = by_id.get(id)?.clone();
            // A workspace card whose loan was not verified stays on the guarded
            // sequential path. If every workspace card is usable, its roots can
            // be prefetched like any others.
            let private = step
                .get("cardId")
                .and_then(Value::as_str)
                .and_then(|card_id| card_by_id(store, card_id))
                .map(|card| card.pointer("/extensions/workspace").is_some())
                .unwrap_or(false);
            (!private || workspace_allowed).then_some(step)
        })
        .collect();
    let (mut prefetched, prefetch_peak) = if parallel > 1 && root_steps.len() > 1 {
        prefetch_root_steps(
            store.clone(),
            task.clone(),
            run_id.clone(),
            nodes.clone(),
            root_steps,
            parallel,
            places.clone(),
        )
    } else {
        (std::collections::HashMap::new(), 1)
    };
    parallel_peak = parallel_peak.max(prefetch_peak);

    for id in ordered.iter().filter(|id| !standby.contains(*id)) {
        if executed.contains(id) {
            continue;
        }
        let Some(step) = by_id.get(id) else { continue };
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
                    executed.insert(id.clone());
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
        let mut outcome = prefetched
            .remove(id)
            .unwrap_or_else(|| run_step(store, step, task, &run_id, &nodes, &produced, places.as_ref()));
        let mut replaced_by: Option<String> = None;
        if let Some(f) = fallbacks.get(id) {
            if fallback_is_due(f, &outcome) {
                if let Some(use_id) = f.get("use").and_then(Value::as_str).map(str::to_string) {
                    // Run the fallback and whatever standby steps it needs. Steps of
                    // the main plan it also needs are normally already produced.
                    let need = dependency_closure(&[use_id.clone()], &deps);
                    let chain_peak = run_needed_steps(
                        store,
                        task,
                        &run_id,
                        &nodes,
                        &by_id,
                        &ordered,
                        &deps,
                        &need,
                        Some(id),
                        &mut produced,
                        &mut executed,
                        &mut evidence,
                        parallel,
                        places.clone(),
                    );
                    parallel_peak = parallel_peak.max(chain_peak);
                    if produced.contains_key(&use_id) {
                        replaced_by = Some(use_id.clone());
                    }
                }
            }
        }
        // No planned fallback: try another open source of the same data at run
        // time (Typescript alternativeStep). Loop steps and fallback steps are
        // left alone; a series must not mix sources, and a fallback is already
        // handled above.
        if replaced_by.is_none() && !outcome.ok && !fallbacks.contains_key(id) && !fallback_uses.contains(id) && !in_loop(id) {
            let mut avoid: Vec<String> = Vec::new();
            if let Some(inputs) = step.get("inputs").and_then(Value::as_object) {
                for reference in inputs.values().filter_map(Value::as_str) {
                    if let Some(rest) = reference.strip_prefix("card:") {
                        if !rest.contains('@') {
                            avoid.push(rest.to_string());
                        }
                    }
                }
            }
            if let Some(alt_base) = crate::planner::runtime_alternative_step(store, step, task, &avoid) {
                let mut k = 1u64;
                let mut alt_id = format!("{id}r{k}");
                while by_id.contains_key(&alt_id) || evidence.iter().any(|e| e.get("stepId").and_then(Value::as_str) == Some(alt_id.as_str())) {
                    k += 1;
                    alt_id = format!("{id}r{k}");
                }
                let mut alt_step = alt_base;
                alt_step["id"] = json!(alt_id);
                let alt_places = alternative_places(store, &alt_step, id, &run_id, places.as_ref());
                let alt_outcome = run_step(store, &alt_step, task, &run_id, &nodes, &produced, &alt_places);
                rank.insert(alt_id.clone(), rank.get(id).copied().unwrap_or(0.0) + 0.5);
                if alt_outcome.ok {
                    produced.insert(alt_id.clone(), alt_outcome.ports.clone());
                    produced.insert(id.clone(), alt_outcome.ports.clone());
                    outcome.evidence["replacedBy"] = json!(alt_id);
                    replaced_by = Some(alt_id.clone());
                } else if let Some(error) = alt_outcome.evidence.get("error").and_then(Value::as_str) {
                    let previous = outcome.evidence.get("error").and_then(Value::as_str).unwrap_or("");
                    outcome.evidence["error"] = json!(format!("{previous}; runtime replan {alt_id} failed: {error}"));
                }
                evidence.push(alt_outcome.evidence);
            }
        }
        // A step that failed only on zones without data keeps its output; the
        // empty zones are named in the evidence instead of failing the run.
        if replaced_by.is_none() {
            rescue_partial(&mut outcome);
        }
        if let Some(use_id) = &replaced_by {
            // Consumers read the fallback's outputs under the primary step's id.
            if let Some(ports) = produced.get(use_id).cloned() {
                produced.insert(id.clone(), ports);
            }
            outcome.evidence["replacedBy"] = json!(use_id);
            evidence.push(outcome.evidence);
        } else if outcome.ok {
            produced.insert(id.clone(), outcome.ports.clone());
            evidence.push(outcome.evidence);
        } else {
            failed = true;
            evidence.push(outcome.evidence);
        }
        executed.insert(id.clone());
    }
    }

    // A fallback that was not needed is recorded as ready, not run (and not a failure).
    for id in &ordered {
        if standby.contains(id) && !executed.contains(id) {
            if let Some(step) = by_id.get(id) {
                evidence.push(json!({
                    "stepId": id,
                    "cardId": step.get("cardId"),
                    "version": "",
                    "nodeId": "—",
                    "status": "skipped",
                    "standby": true,
                    "startedAt": now(),
                    "finishedAt": now(),
                    "checks": [],
                    "outputs": {},
                    "error": "fallback not needed",
                }));
            }
        }
    }
    evidence.sort_by(|a, b| {
        let ra = a
            .get("stepId")
            .and_then(Value::as_str)
            .and_then(|id| rank.get(id).copied())
            .unwrap_or(f64::MAX);
        let rb = b
            .get("stepId")
            .and_then(Value::as_str)
            .and_then(|id| rank.get(id).copied())
            .unwrap_or(f64::MAX);
        ra.partial_cmp(&rb).unwrap_or(std::cmp::Ordering::Equal)
    });

    // OGE composes lazily. A final OGE result is evaluated now so the run has
    // a real artifact to show and to report, just as the reference executor
    // does. A failed materialisation means there is no final result.
    if !failed && !materialise_final_oge(&run_id, &steps, &mut evidence) {
        failed = true;
    }

    let wall_ms = began.elapsed().as_millis() as u64;
    let acceptance = if failed { json!({}) } else { run_auto_acceptance(store, task, &evidence) };
    let run = json!({
        "id": run_id,
        "taskId": task.get("id"),
        "planId": plan.get("id"),
        "status": if failed { "failed" } else { "succeeded" },
        "evidence": evidence,
        "acceptance": acceptance,
        "failure": if failed { json!("execution_failed") } else { Value::Null },
        "timing": { "wallMs": wall_ms, "workMs": wall_ms, "criticalPath": ordered, "criticalMs": wall_ms, "parallel": parallel_peak },
        "userId": user.id,
        "projectId": project.id,
        "sessionId": session,
        "createdAt": started,
        "finishedAt": now(),
    });

    save_run_records(store, plan, task, &run)?;
    Ok(run)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn outcomes_preview() -> Value {
        json!({ "preview": { "geojson": { "features": [{ "type": "Feature" }] } } })
    }

    fn step(id: &str, inputs: Value) -> Value {
        json!({ "id": id, "cardId": "gc:operator/x", "inputs": inputs, "params": {} })
    }

    #[test]
    fn loops_expand_into_flat_steps_with_period_reads_and_gathers() {
        let plan = json!({
            "steps": [
                { "id": "s1", "cardId": "gc:operator/zonal-stats",
                  "inputs": { "values": "card:gc:data/x@each", "zones": "card:gc:data/z" }, "params": {} },
                { "id": "s2", "cardId": "gc:operator/zone-trend",
                  "inputs": { "series": "step:s1.table[]" }, "params": { "labels": "2000,2005" } }
            ],
            "groups": [{ "id": "g1", "steps": ["s1"], "over": "period", "values": [2000, 2005] }]
        });
        let flat = expand_plan(&plan).unwrap();
        let ids: Vec<&str> = flat.iter().filter_map(|s| s["id"].as_str()).collect();
        assert_eq!(ids, vec!["s1-2000", "s1-2005", "s2"]);
        assert_eq!(flat[0]["inputs"]["values"], "card:gc:data/x@2000");
        assert_eq!(flat[1]["inputs"]["values"], "card:gc:data/x@2005");
        assert_eq!(flat[2]["inputs"]["series#0"], "step:s1-2000.table");
        assert_eq!(flat[2]["inputs"]["series#1"], "step:s1-2005.table");
        assert_eq!(order(&flat).unwrap(), vec!["s1-2000", "s1-2005", "s2"]);
    }

    #[test]
    fn workflow_steps_are_inlined_for_placement() {
        let store = std::sync::Arc::new(crate::store::SharedState::new(
            gh_store::State::fresh(),
            std::path::PathBuf::from("/tmp/nonexistent-workflow-store.json"),
        ));
        {
            let mut state = store.lock();
            state.cards.push(json!({
                "id": "gc:workflow/pop-by-zone",
                "version": "0.1.0",
                "type": "workflow",
                "discoverable": { "name": { "en": "Population by zone" }, "summary": { "en": "x" } },
                "workflow": {
                    "steps": [
                        { "id": "s1", "cardId": "gc:operator/zonal-stats",
                          "inputs": { "values": "card:gc:data/worldpop-2020", "zones": "card:gc:data/admin-districts" }, "params": {} },
                        { "id": "s2", "cardId": "gc:operator/choropleth",
                          "inputs": { "features": "step:s1.table" }, "params": {} }
                    ],
                    "inputs": [{ "name": "zones", "to": ["s1.zones"] }],
                    "outputs": [{ "name": "table", "from": "s1.table" }, { "name": "map", "from": "s2.map" }]
                }
            }));
        }
        let plan = json!({
            "steps": [
                { "id": "w", "cardId": "gc:workflow/pop-by-zone",
                  "inputs": { "zones": "card:gc:data/admin-districts" }, "params": {} },
                { "id": "m", "cardId": "gc:operator/choropleth",
                  "inputs": { "features": "step:w.table", "other": "step:w.map" }, "params": {} }
            ]
        });
        let flat = expand_plan_with(&plan, Some(&store)).unwrap();
        let ids: Vec<&str> = flat.iter().filter_map(|s| s["id"].as_str()).collect();
        assert_eq!(ids, vec!["w-s1", "w-s2", "m"]);
        assert_eq!(flat[0]["inputs"]["zones"], "card:gc:data/admin-districts");
        assert_eq!(flat[0]["inputs"]["values"], "card:gc:data/worldpop-2020");
        assert_eq!(flat[1]["inputs"]["features"], "step:w-s1.table");
        assert_eq!(flat[2]["inputs"]["features"], "step:w-s1.table");
        assert_eq!(flat[2]["inputs"]["other"], "step:w-s2.map");
    }

    #[test]
    fn each_outside_a_loop_is_refused() {
        let plan = json!({
            "steps": [{ "id": "s1", "cardId": "gc:operator/zonal-stats",
                        "inputs": { "values": "card:gc:data/x@each" }, "params": {} }]
        });
        assert!(expand_plan(&plan).unwrap_err().contains("@each"));
    }

    #[test]
    fn fallback_steps_and_their_exclusive_inputs_stay_on_standby() {
        let mut deps: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();
        deps.insert("s1".into(), vec![]);
        deps.insert("s2".into(), vec!["s1".into()]);
        deps.insert("s3".into(), vec![]);
        let mut fallbacks: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
        fallbacks.insert("s1".into(), json!({ "step": "s1", "use": "s3", "when": ["failed"] }));
        let ordered: Vec<String> = vec!["s1".into(), "s2".into(), "s3".into()];
        let standby = standby_steps(&ordered, &deps, &fallbacks);
        assert!(standby.contains("s3"));
        assert!(!standby.contains("s1"));
        assert!(!standby.contains("s2"));
    }

    #[test]
    fn transport_noise_is_retryable_and_request_errors_are_not() {
        assert!(retryable_node_error("timed out reading from node"));
        assert!(retryable_node_error("Resource temporarily unavailable (os error 35)"));
        assert!(retryable_node_error("HTTP 429: too many requests"));
        assert!(!retryable_node_error("Contract unmet: bbox outside coverage"));
        assert!(!retryable_node_error("input values is not a raster"));
    }

    #[test]
    fn only_coverage_failures_turn_into_a_partial_coverage_warning() {
        let mut ports = Map::new();
        ports.insert("table".into(), json!({ "preview": { "geojson": { "features": [{ "type": "Feature" }] } } }));
        let mut outcome = StepOutcome {
            evidence: json!({
                "stepId": "s1", "status": "failed", "error": "coverage.complete: no valid cells in A",
                "checks": [{ "name": "coverage.complete", "ok": false, "detail": "no valid cells in A" }],
                "outputs": { "table": outcomes_preview() }
            }),
            ok: false,
            ports,
        };
        assert!(rescue_partial(&mut outcome));
        assert!(outcome.ok);
        assert_eq!(outcome.evidence["status"], "ok");
        assert_eq!(outcome.evidence["checks"][0]["name"], "warning:coverage.empty");
        assert_eq!(outcome.evidence["checks"][0]["ok"], true);

        let mut hard = StepOutcome {
            evidence: json!({
                "stepId": "s1", "status": "failed",
                "checks": [{ "name": "range.plausible", "ok": false }], "outputs": {}
            }),
            ok: false,
            ports: Map::new(),
        };
        assert!(!rescue_partial(&mut hard));
        assert!(!hard.ok);
    }

    #[test]
    fn a_fallback_can_trigger_on_a_named_failed_check() {
        let fallback = json!({ "step": "s1", "use": "s4", "when": ["check:points.assigned"] });
        let outcome = StepOutcome {
            evidence: json!({
                "stepId": "s1", "status": "ok",
                "checks": [{ "name": "points.assigned", "ok": false, "detail": "93%" }], "outputs": {}
            }),
            ok: true,
            ports: Map::new(),
        };
        assert!(fallback_is_due(&fallback, &outcome));
        let failed = json!({ "step": "s1", "use": "s4", "when": ["failed"] });
        assert!(!fallback_is_due(&failed, &outcome));
    }

    #[test]
    fn acceptance_reads_outputs_and_checks_from_the_evidence() {
        let store = std::sync::Arc::new(crate::store::SharedState::new(
            gh_store::State::fresh(),
            std::path::PathBuf::from("/tmp/nonexistent-acceptance-store.json"),
        ));
        let task = json!({
            "acceptance": [
                { "id": "map", "check": "output:cartography.map" },
                { "id": "source", "check": "read:data" },
                { "id": "range", "check": "checks:range.plausible" },
                { "id": "unknown", "check": "not.a.kind" }
            ]
        });
        let evidence = vec![json!({
            "cardId": "gc:operator/choropleth",
            "outputs": { "map": { "kind": "document" } },
            "checks": [
                { "name": "read:gc:data/x", "ok": true },
                { "name": "range.plausible", "ok": true }
            ]
        })];
        let got = run_auto_acceptance(&store, &task, &evidence);
        assert_eq!(got["map"], true);
        assert_eq!(got["source"], true);
        assert_eq!(got["range"], true);
        assert_eq!(got["unknown"], false);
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
