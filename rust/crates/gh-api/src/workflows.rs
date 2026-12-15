//! Saving what is on the canvas as a workflow card.
//!
//! A workflow is a plan that became a card: its steps keep their card bindings,
//! the inputs that came from outside the selection become its own input ports,
//! and what nothing consumes becomes its output ports. That makes it usable as
//! one step later — the canvas saved it the way it would be wired.

use gh_core::{Project, User};
use serde_json::{json, Map, Value};

use crate::error::ApiError;
use crate::store::Shared;

fn card_of(store: &Shared, id: &str) -> Option<Value> {
    let state = store.lock();
    state
        .cards
        .iter()
        .chain(state.user_cards.iter())
        .find(|c| c.get("id").and_then(Value::as_str) == Some(id))
        .cloned()
}

fn slug(text: &str) -> String {
    let lowered: String = text
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let trimmed = lowered.trim_matches('-').to_string();
    let chip: String = trimmed.chars().take(40).collect();
    if chip.is_empty() { "solution".into() } else { chip }
}

fn role_of(store: &Shared, card_id: &str, port: &str) -> Value {
    card_of(store, card_id)
        .and_then(|card| {
            card.get("invocable")
                .and_then(|i| i.get("inputs"))
                .and_then(Value::as_array)
                .and_then(|ports| {
                    ports
                        .iter()
                        .find(|p| p.get("name").and_then(Value::as_str) == Some(port))
                        .cloned()
                })
        })
        .unwrap_or_else(|| json!({ "kind": "vector", "required": true }))
}

pub fn create(
    store: &Shared,
    user: &User,
    project: &Project,
    body: &Value,
) -> Result<Value, ApiError> {
    let name: String = body
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .chars()
        .take(80)
        .collect();
    if name.is_empty() {
        return Err(ApiError::bad_request("name is required"));
    }
    let mut steps: Vec<Value> = body
        .get("steps")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if steps.is_empty() || steps.len() > 60 {
        return Err(ApiError::bad_request("1–60 steps are required"));
    }
    let ids: Vec<String> = steps
        .iter()
        .filter_map(|s| s.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    // Every step must name a card this catalogue knows.
    for step in &steps {
        let card_id = step.get("cardId").and_then(Value::as_str).unwrap_or("");
        if card_of(store, card_id).is_none() {
            return Err(ApiError::bad_request("unknown card in steps"));
        }
    }

    // Inputs that come from a step outside the selection become the workflow's
    // own ports; the step forgets them and the port is wired instead.
    let mut exposed: Vec<Value> = Vec::new();
    for step in steps.iter_mut() {
        let step_id = step.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        let card_id = step.get("cardId").and_then(Value::as_str).unwrap_or("").to_string();
        let Some(inputs) = step.get_mut("inputs").and_then(Value::as_object_mut) else {
            continue;
        };
        let keys: Vec<(String, String)> = inputs
            .iter()
            .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
            .filter(|(_, r)| r.starts_with("step:") && !ids.iter().any(|id| r[5..].starts_with(&format!("{id}."))))
            .collect();
        for (key, reference) in keys {
            inputs.remove(&key);
            let target = format!("{step_id}.{key}");
            if let Some(had) = exposed.iter_mut().find(|e| e.get("ref").and_then(Value::as_str) == Some(reference.as_str())) {
                if let Some(to) = had.get_mut("to").and_then(Value::as_array_mut) {
                    to.push(json!(target));
                }
                continue;
            }
            let base_port = key.split('#').next().unwrap_or(&key);
            let mut port_name = base_port.to_string();
            if exposed.iter().any(|e| e.get("name").and_then(Value::as_str) == Some(port_name.as_str())) {
                port_name = format!("{base_port}_{}", exposed.len() + 1);
            }
            let mut port = role_of(store, &card_id, base_port);
            port["name"] = json!(port_name);
            port["required"] = json!(true);
            exposed.push(json!({ "name": port_name, "to": [target], "ref": reference, "port": port }));
        }
    }

    // What nothing consumes are the outputs.
    let consumed: Vec<String> = steps
        .iter()
        .flat_map(|s| {
            s.get("inputs")
                .and_then(Value::as_object)
                .map(|i| i.values().filter_map(Value::as_str).filter_map(|r| r.strip_prefix("step:").map(|x| x.split('.').next().unwrap_or("").to_string())).collect::<Vec<_>>())
                .unwrap_or_default()
        })
        .collect();
    let mut outputs: Vec<Value> = Vec::new();
    for step in &steps {
        let step_id = step.get("id").and_then(Value::as_str).unwrap_or("");
        if consumed.iter().any(|c| c == step_id) {
            continue;
        }
        let card = step.get("cardId").and_then(Value::as_str).and_then(|id| card_of(store, id));
        let Some(card) = card else { continue };
        let Some(ports) = card.get("invocable").and_then(|i| i.get("outputs")).and_then(Value::as_array) else {
            continue;
        };
        for out in ports {
            let base = out.get("name").and_then(Value::as_str).unwrap_or("out");
            let mut out_name = base.to_string();
            if outputs.iter().any(|o| o.get("name").and_then(Value::as_str) == Some(out_name.as_str())) {
                out_name = format!("{base}_{step_id}");
            }
            outputs.push(json!({ "name": out_name, "from": format!("{step_id}.{base}"), "port": out }),
            );
        }
    }

    // `task:` references are the slots the workflow fills from the task it runs under.
    let mut slots: Vec<String> = steps
        .iter()
        .flat_map(|s| {
            s.get("inputs")
                .and_then(Value::as_object)
                .map(|i| {
                    i.values()
                        .filter_map(Value::as_str)
                        .filter(|r| r.starts_with("task:"))
                        .map(str::to_string)
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default()
        })
        .collect();
    slots.sort();
    slots.dedup();
    let plan = json!({ "id": "wf", "origin": "manual", "attempt": 1, "assumptions": [], "steps": steps });
    let report = crate::validator::validate_plan(store, &plan, body.get("task"));
    let valid = report.get("ok").and_then(Value::as_bool).unwrap_or(false);
    let issues = report
        .get("issues")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter(|i| i.get("severity").and_then(Value::as_str) == Some("error")).count())
        .unwrap_or(0);

    let id = format!("gc:workflow/{}-{:04x}", slug(&name), (now_millis() % 0xffff) as u16);
    let mut coverage = json!({});
    let bboxes: Vec<Vec<f64>> = steps
        .iter()
        .filter_map(|s| s.get("cardId").and_then(Value::as_str))
        .filter_map(|id| card_of(store, id))
        .filter_map(|c| c.pointer("/discoverable/coverage/bbox").and_then(Value::as_array).cloned())
        .filter_map(|b| b.iter().filter_map(Value::as_f64).collect::<Vec<f64>>().into())
        .filter(|b: &Vec<f64>| b.len() == 4)
        .collect();
    if let Some(first) = bboxes.first() {
        let merged = vec![
            bboxes.iter().map(|b| b[0]).fold(f64::NEG_INFINITY, f64::max),
            bboxes.iter().map(|b| b[1]).fold(f64::NEG_INFINITY, f64::max),
            bboxes.iter().map(|b| b[2]).fold(f64::INFINITY, f64::min),
            bboxes.iter().map(|b| b[3]).fold(f64::INFINITY, f64::min),
        ];
        if merged[0] < merged[2] && merged[1] < merged[3] {
            coverage["bbox"] = json!(merged);
        }
        let _ = first;
    }
    let step_names: Vec<String> = steps
        .iter()
        .filter_map(|s| s.get("cardId").and_then(Value::as_str))
        .filter_map(|id| card_of(store, id))
        .filter_map(|c| c.pointer("/discoverable/name/en").and_then(Value::as_str).map(str::to_string))
        .collect();
    let card = json!({
        "id": id,
        "version": "0.1.0",
        "type": "workflow",
        "source": "local",
        "status": "draft",
        "discoverable": {
            "name": { "en": name, "zh-CN": name },
            "summary": {
                "en": format!("Solution saved from the canvas: {} steps ({}).", steps.len(), step_names.join(", ")),
                "zh-CN": format!("来自画布的方案：{} 个步骤。", steps.len()),
            },
            "topics": [],
            "concepts": [],
            "keywords": ["solution", "workflow"],
            "coverage": coverage,
            "provider": { "id": user.id, "name": user.name, "node": "local" },
            "license": "CC-BY-4.0",
        },
        "invocable": {
            "binding": { "protocol": "local", "uri": format!("workflow://{}", slug(&name)) },
            "auth": "project",
            "inputs": exposed.iter().map(|e| e.get("port").cloned().unwrap_or(Value::Null)).collect::<Vec<_>>(),
            "params": [],
            "outputs": outputs.iter().map(|o| o.get("port").cloned().unwrap_or(Value::Null)).collect::<Vec<_>>(),
        },
        "extensions": { "solution": { "valid": valid, "savedFrom": "canvas" } },
        "evaluation": { "ratings": 0, "runs": 0 },
        "workflow": {
            "steps": steps,
            "acceptance": [],
            "inputs": exposed.iter().map(|e| json!({ "name": e.get("name"), "to": e.get("to") })).collect::<Vec<_>>(),
            "outputs": outputs.iter().map(|o| json!({ "name": o.get("name"), "from": o.get("from") })).collect::<Vec<_>>(),
            "slots": slots,
        },
    });
    let id = card.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    let mut state = store.lock();
    state.user_cards.retain(|c| c.get("id").and_then(Value::as_str) != Some(id.as_str()));
    state.user_cards.push(card.clone());
    state.ownership.insert(
        id,
        gh_store::Ownership {
            user_id: user.id.clone(),
            project_id: project.id.clone(),
        },
    );
    store.save(&state)?;
    Ok(json!({ "card": card, "valid": valid, "issues": issues }))
}

fn now_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}
