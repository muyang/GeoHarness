//! Plan validation: `validatePlan()` from `shared/validator/contract.ts`.
//!
//! The report is what the workbench shows next to a plan: `ok`, the issues, the
//! state of every edge, and the checks that passed. This port implements the
//! structural half — the plan names known, invocable cards; its steps and ports
//! exist; its inputs are connected; it is a DAG within the step limit; and the
//! task has no blocking gap.
//!
//! The contract half — CRS compatibility, raster resolution, temporal coverage —
//! lives in `contract.rs` and is folded into this report. What is still not
//! checked here: value-kind rules between ports, and node availability (that
//! depends on the network, not the plan). The report never claims more than it
//! checked.

use serde_json::{json, Map, Value};

use crate::executor::parse_ref;
use crate::store::Shared;

/// `MAX_PLAN_STEPS`.
const MAX_PLAN_STEPS: usize = 60;

fn issue(severity: &str, code: &str, message: impl Into<String>) -> Value {
    json!({ "severity": severity, "code": code, "params": {}, "message": message.into() })
}

fn at(mut value: Value, step: &str, input: Option<&str>) -> Value {
    value["stepId"] = json!(step);
    if let Some(input) = input {
        value["input"] = json!(input);
    }
    value
}

fn card_of<'a>(cards: &'a [Value], id: &str) -> Option<&'a Value> {
    cards
        .iter()
        .find(|card| card.get("id").and_then(Value::as_str) == Some(id))
}

fn ports(card: &Value, direction: &str) -> Vec<Value> {
    card.get("invocable")
        .and_then(|i| i.get(direction))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

/// `validatePlan()`: the report on a plan against the catalogue and the task.
pub fn validate_plan(store: &Shared, plan: &Value, task: Option<&Value>) -> Value {
    let mut issues: Vec<Value> = Vec::new();
    let mut edges = Map::new();
    let mut passed = Map::new();

    let cards: Vec<Value> = {
        let state = store.lock();
        state
            .cards
            .iter()
            .chain(state.user_cards.iter())
            .cloned()
            .collect()
    };

    let steps = plan
        .get("steps")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if steps.len() > MAX_PLAN_STEPS {
        issues.push(json!({
            "severity": "error",
            "code": "PLAN_TOO_LARGE",
            "params": { "steps": steps.len(), "max": MAX_PLAN_STEPS },
            "message": format!("The plan runs {} steps; at most {MAX_PLAN_STEPS} are allowed. Split the task.", steps.len()),
        }));
    }

    // A task with a blocking gap cannot be planned at all.
    if let Some(task) = task {
        for field in ["goal", "area", "time", "outputs"] {
            let Some(value) = task.get(field) else { continue };
            let blocking = value.get("blocking").and_then(Value::as_bool).unwrap_or(false);
            let status = value.get("status").and_then(Value::as_str).unwrap_or("");
            if blocking && status != "explicit" {
                issues.push(json!({
                    "severity": "error",
                    "code": "TASK_GAP",
                    "params": { "field": field },
                    "message": format!("TaskSpec field \"{field}\" is {status} and would change the result; ask the user."),
                }));
            }
        }
    }

    let order = match crate::executor::order(&steps) {
        Ok(order) => order,
        Err(_) => {
            issues.push(issue("error", "CYCLE", "The plan contains a cycle; steps must form a DAG."));
            Vec::new()
        }
    };

    for step in &steps {
        let step_id = step.get("id").and_then(Value::as_str).unwrap_or("");
        let card_id = step.get("cardId").and_then(Value::as_str).unwrap_or("");
        match card_of(&cards, card_id) {
            None => issues.push(at(
                issue("error", "UNKNOWN_CARD", format!("Card {card_id} is not in the catalogue.")),
                step_id,
                None,
            )),
            Some(card) => {
                let invocable = card.get("invocable").filter(|i| !i.is_null());
                if invocable.is_none() {
                    issues.push(at(
                        issue(
                            "error",
                            "NOT_INVOCABLE",
                            format!("Card {card_id} declares no binding and cannot run."),
                        ),
                        step_id,
                        None,
                    ));
                    continue;
                }
                let declared: Vec<String> = ports(card, "inputs")
                    .iter()
                    .filter_map(|p| p.get("name").and_then(Value::as_str).map(str::to_string))
                    .collect();
                let bound: Vec<(String, String)> = step
                    .get("inputs")
                    .and_then(Value::as_object)
                    .map(|m| {
                        m.iter()
                            .map(|(k, v)| (k.clone(), v.as_str().unwrap_or("").to_string()))
                            .collect()
                    })
                    .unwrap_or_default();

                for (name, _) in &bound {
                    if !declared.contains(name) {
                        issues.push(at(
                            issue(
                                "error",
                                "UNKNOWN_PORT",
                                format!("Card {card_id} has no input port \"{name}\"."),
                            ),
                            step_id,
                            Some(name),
                        ));
                    }
                }
                for port in ports(card, "inputs") {
                    let Some(name) = port.get("name").and_then(Value::as_str) else { continue };
                    if port.get("required") == Some(&Value::Bool(false)) {
                        // Optional ports (zone-score c3..c6, uncertainty-note headline …)
                        // may stay unbound; the card fills their defaults.
                        continue;
                    }
                    let reference = bound
                        .iter()
                        .find(|(n, _)| n == name)
                        .map(|(_, r)| r.clone());
                    match reference {
                        None => issues.push(at(
                            issue(
                                "error",
                                "MISSING_INPUT",
                                format!("Required input \"{name}\" of step {step_id} is not connected."),
                            ),
                            step_id,
                            Some(name),
                        )),
                        Some(reference) => match parse_ref(&reference) {
                            Some(crate::executor::InputRef::Step { step: from, port: from_port }) => {
                                if !steps.iter().any(|s| s.get("id").and_then(Value::as_str) == Some(from.as_str())) {
                                    issues.push(at(
                                        issue(
                                            "error",
                                            "UNKNOWN_STEP",
                                            format!("Input \"{name}\" reads step {from}, which is not in the plan."),
                                        ),
                                        step_id,
                                        Some(name),
                                    ));
                                } else if !order.is_empty() && !order.contains(&from) {
                                    // Unreachable after a cycle report; kept for clarity.
                                    edges.insert(format!("{step_id}.{name}"), json!("incompatible"));
                                } else {
                                    edges.insert(format!("{step_id}.{name}"), json!("valid"));
                                }
                                let _ = from_port;
                            }
                            Some(crate::executor::InputRef::Card(id)) => {
                                // card refs may be pinned to a period: card:<id>@2010 / @latest.
                                let base_id = id.split('@').next().unwrap_or(&id).to_string();
                                if card_of(&cards, &base_id).is_some() {
                                    edges.insert(format!("{step_id}.{name}"), json!("valid"));
                                } else {
                                    issues.push(at(
                                        issue(
                                            "error",
                                            "UNKNOWN_CARD",
                                            format!("Input \"{name}\" names card {id}, which is not in the catalogue."),
                                        ),
                                        step_id,
                                        Some(name),
                                    ));
                                }
                            }
                            None => {
                                edges.insert(format!("{step_id}.{name}"), json!("needs_rule"));
                            }
                        },
                    }
                }
                // Numbers have physical bounds in the TypeScript validator; nothing
                // has run here yet, so there is no check to record as passed.
                passed.insert(step_id.to_string(), json!([]));
            }
        }
    }

    // Fallback wiring: a fallback stands in for one step and must not be read
    // by the plan's consumers, must not depend on the step it would replace,
    // and must be unique per step. These are the TypeScript validator's
    // FALLBACK_INVALID rules; without them a cyclic fallback dependency could
    // reach the executor and be forced onto its guarded path.
    let mut deps: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();
    let mut consumers: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();
    for step in &steps {
        let Some(id) = step.get("id").and_then(Value::as_str) else { continue };
        let mut ds: Vec<String> = Vec::new();
        if let Some(inputs) = step.get("inputs").and_then(Value::as_object) {
            for reference in inputs.values().filter_map(Value::as_str) {
                if let Some(crate::executor::InputRef::Step { step: from, .. }) = parse_ref(reference) {
                    if !ds.contains(&from) {
                        ds.push(from);
                    }
                }
            }
        }
        for from in &ds {
            consumers.entry(from.clone()).or_default().push(id.to_string());
        }
        deps.insert(id.to_string(), ds);
    }
    if let Some(fallbacks) = plan.get("fallbacks").and_then(Value::as_array) {
        let mut counts: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
        for fallback in fallbacks {
            let step_id = fallback.get("step").and_then(Value::as_str).unwrap_or("");
            let use_id = fallback.get("use").and_then(Value::as_str).unwrap_or("");
            let invalid = |message: String| {
                at(issue("error", "FALLBACK_INVALID", message), step_id, None)
            };
            if !deps.contains_key(step_id) || !deps.contains_key(use_id) {
                issues.push(invalid(format!(
                    "Fallback {step_id} → {use_id}: {} is not a step of the plan.",
                    if deps.contains_key(step_id) { use_id } else { step_id }
                )));
                continue;
            }
            if step_id == use_id {
                issues.push(invalid(format!("Step {step_id} cannot be its own fallback.")));
                continue;
            }
            *counts.entry(step_id.to_string()).or_default() += 1;
            if let Some(readers) = consumers.get(use_id) {
                if !readers.is_empty() {
                    issues.push(invalid(format!(
                        "Fallback {use_id} is read by {}; a fallback only runs in place of {step_id}.",
                        readers.join(", ")
                    )));
                    continue;
                }
            }
            let mut ancestors: Vec<String> = vec![use_id.to_string()];
            let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
            let mut cycle = false;
            while let Some(current) = ancestors.pop() {
                if !seen.insert(current.clone()) {
                    continue;
                }
                if current == step_id {
                    cycle = true;
                    break;
                }
                if let Some(dependencies) = deps.get(&current) {
                    for dependency in dependencies {
                        ancestors.push(dependency.clone());
                    }
                }
            }
            if cycle {
                issues.push(invalid(format!(
                    "Fallback {use_id} depends on {step_id}, the step it would replace."
                )));
            }
        }
        let mut doubled: Vec<String> = counts
            .iter()
            .filter(|(_, count)| **count > 1)
            .map(|(id, _)| id.clone())
            .collect();
        doubled.sort();
        for step_id in doubled {
            issues.push(at(
                issue(
                    "error",
                    "FALLBACK_INVALID",
                    format!("Step {step_id} has more than one fallback; chain them instead."),
                ),
                &step_id,
                None,
            ));
        }
    }

    // The contract half: CRS, resolution and temporal. Kept in its own module
    // because the rules are value-level, not wiring-level.
    let contract = crate::contract::issues(&cards, &steps, task);
    for issue in &contract {
        if let (Some(step), Some(input)) = (
            issue.get("stepId").and_then(Value::as_str),
            issue.get("input").and_then(Value::as_str),
        ) {
            edges.insert(format!("{step}.{input}"), json!("incompatible"));
        }
        issues.push(issue.clone());
    }

    let ok = issues
        .iter()
        .all(|i| i.get("severity").and_then(Value::as_str) != Some("error"));
    json!({
        "ok": ok && !steps.is_empty(),
        "issues": issues,
        "edges": edges,
        "passed": passed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> Shared {
        std::sync::Arc::new(crate::store::SharedState::new(
            gh_store::State::fresh(),
            std::path::PathBuf::from("/tmp/nonexistent-validator-test.json"),
        ))
    }

    fn planned() -> Value {
        json!({
            "id": "plan_1",
            "origin": "template",
            "steps": [
                { "id": "s1", "cardId": "gc:operator/zonal-density",
                  "inputs": { "values": "card:gc:data/worldpop-2020" }, "params": {} },
                { "id": "s2", "cardId": "gc:operator/choropleth",
                  "inputs": { "features": "step:s1.table" }, "params": { "classes": 5 } },
            ],
        })
    }

    #[test]
    fn a_fallback_that_depends_on_its_primary_is_invalid() {
        let plan = json!({
            "id": "plan_fb_cycle",
            "origin": "manual",
            "steps": [
                { "id": "s1", "cardId": "gc:operator/zonal-density", "inputs": { "values": "card:gc:data/worldpop-2020" }, "params": {} },
                { "id": "s2", "cardId": "gc:operator/choropleth", "inputs": { "features": "step:s1.table" }, "params": {} },
            ],
            "fallbacks": [{ "step": "s1", "use": "s2", "when": ["failed"] }],
        });
        let report = validate_plan(&store(), &plan, None);
        let issues: Vec<&Value> = report["issues"].as_array().unwrap().iter().collect();
        let bad = issues.iter().find(|i| i["code"] == "FALLBACK_INVALID").expect("fallback issue");
        assert!(bad["message"].as_str().unwrap().contains("depends on s1"));
    }

    #[test]
    fn a_clean_plan_is_ok_except_for_the_input_it_leaves_open() {
        let report = validate_plan(&store(), &planned(), None);
        assert_eq!(report["ok"], false);
        let codes: Vec<&str> = report["issues"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|i| i["code"].as_str())
            .collect();
        assert_eq!(codes, vec!["MISSING_INPUT"]);
        assert_eq!(report["edges"]["s2.features"], "valid");
    }

    #[test]
    fn an_unknown_card_and_a_cycle_are_both_reported() {
        let plan = json!({
            "id": "plan_2",
            "origin": "manual",
            "steps": [
                { "id": "a", "cardId": "gc:operator/nope", "inputs": {}, "params": {} },
                { "id": "b", "cardId": "gc:operator/choropleth", "inputs": { "features": "step:a.out" }, "params": {} },
                { "id": "c", "cardId": "gc:operator/choropleth", "inputs": { "features": "step:c.out" }, "params": {} },
            ],
        });
        let report = validate_plan(&store(), &plan, None);
        let codes: Vec<&str> = report["issues"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|i| i["code"].as_str())
            .collect();
        assert!(codes.contains(&"UNKNOWN_CARD"), "{codes:?}");
        assert!(codes.contains(&"CYCLE"), "{codes:?}");
    }

    #[test]
    fn a_blocking_task_field_is_a_gap() {
        let task = json!({ "area": { "value": null, "status": "missing", "blocking": true } });
        let report = validate_plan(&store(), &planned(), Some(&task));
        assert!(report["issues"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["code"] == "TASK_GAP" && i["params"]["field"] == "area"));
    }
}