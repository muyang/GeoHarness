//! Planning with the model: when the contract planner cannot finish a plan, ask
//! the model for one — and let the validator decide whether it is allowed.
//!
//! The model is never trusted with the answer. It proposes; the catalogue and the
//! contract rules dispose:
//!
//! * every `cardId` must exist in the catalogue;
//! * every `step:<id>.<port>` reference must name a step that comes earlier;
//! * the finished plan must pass `validate_plan` with no error.
//!
//! Anything else is thrown away and the caller keeps what it had. A model that
//! invents a step that cannot run is a model that produced nothing.

use serde_json::{json, Value};

use crate::llm;
use crate::store::Shared;

/// The cards the model may choose from, as compact lines.
fn catalogue_brief(store: &Shared, limit: usize) -> (Vec<String>, Vec<String>) {
    let state = store.lock();
    let cards = state
        .cards
        .iter()
        .filter(|c| c.get("invocable").and_then(|i| i.get("binding")).is_some())
        .cloned()
        .collect::<Vec<_>>();
    let mut ids = Vec::new();
    let mut lines = Vec::new();
    for card in cards.iter().take(limit) {
        let Some(id) = card.get("id").and_then(Value::as_str) else { continue };
        let kind = card.get("type").and_then(Value::as_str).unwrap_or("?");
        let inputs: Vec<String> = card
            .get("invocable")
            .and_then(|i| i.get("inputs"))
            .and_then(Value::as_array)
            .map(|ports| {
                ports
                    .iter()
                    .filter_map(|p| {
                        let name = p.get("name").and_then(Value::as_str)?;
                        let semantic = p.get("semantic").and_then(Value::as_str).unwrap_or("*");
                        Some(format!("{name}:{semantic}"))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let outputs: Vec<String> = card
            .get("invocable")
            .and_then(|i| i.get("outputs"))
            .and_then(Value::as_array)
            .map(|ports| {
                ports
                    .iter()
                    .filter_map(|p| {
                        let name = p.get("name").and_then(Value::as_str)?;
                        let semantic = p.get("semantic").and_then(Value::as_str).unwrap_or("*");
                        Some(format!("{name}:{semantic}"))
                    })
                    .collect()
            })
            .unwrap_or_default();
        ids.push(id.to_string());
        lines.push(format!(
            "- {id} [{kind}] in({}) out({})",
            inputs.join(", "),
            outputs.join(", ")
        ));
    }
    (ids, lines)
}

fn system_prompt(catalogue: &[String], guidance: &str) -> String {
    let mut prompt = format!(
        r#"You plan a geospatial analysis with the cards below. Answer with one JSON object, nothing else.

Shape:
  {{"steps": [{{"id": "s1", "cardId": "...", "inputs": {{"port": "step:s1.out" | "card:gc:data/..."}}, "params": {{}}}}],
   "why": "one sentence on why this order"}}

Rules:
- Use only card ids from the list.
- A step reads either a data card (`card:<id>`) or an earlier step's output (`step:<stepId>.<port>`).
- Every required input must be connected; ids must be s1, s2, … in dependency order.
- Keep it as short as the task allows.

Cards:
{}"#,
        catalogue.join("\n")
    );
    if !guidance.trim().is_empty() {
        prompt.push_str(
            "\n\nGeoKG field guidance for this task (advisory: use it to choose the method and avoid pitfalls; \
             the rules above and the catalogue still decide, and no card outside the list may be used):\n",
        );
        prompt.push_str(guidance.trim());
    }
    prompt
}

fn user_prompt(task: &Value) -> String {
    let field = |name: &str| {
        task.get(name)
            .and_then(|f| f.get("value"))
            .cloned()
            .unwrap_or(Value::Null)
    };
    format!(
        "Task:\n  goal: {}\n  area: {}\n  time: {}\n  outputs: {}\n\nPlan it.",
        field("goal"),
        field("area"),
        field("time"),
        field("outputs")
    )
}

fn parse_reply(text: &str) -> Option<Value> {
    let trimmed = text.trim();
    let body = if trimmed.starts_with("```") {
        let without_open = trimmed.split_once('\n').map(|(_, rest)| rest).unwrap_or(trimmed);
        without_open
            .rsplit_once("```")
            .map(|(inner, _)| inner)
            .unwrap_or(without_open)
    } else {
        trimmed
    };
    serde_json::from_str::<Value>(body.trim()).ok().filter(Value::is_object)
}

/// Check a proposed plan against the catalogue before it is even validated.
fn structurally_plausible(plan: &Value, known: &[String]) -> Result<(), String> {
    let steps = plan
        .get("steps")
        .and_then(Value::as_array)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "the proposed plan has no steps".to_string())?;
    if steps.len() > 12 {
        return Err(format!("the proposed plan has {} steps", steps.len()));
    }
    let mut seen: Vec<String> = Vec::new();
    for (index, step) in steps.iter().enumerate() {
        let expected = format!("s{}", index + 1);
        let id = step.get("id").and_then(Value::as_str).unwrap_or("");
        if id != expected {
            return Err(format!("step ids must be s1, s2, …; got {id} at position {index}"));
        }
        let card_id = step.get("cardId").and_then(Value::as_str).unwrap_or("");
        if !known.iter().any(|k| k == card_id) {
            return Err(format!("card {card_id} is not in the catalogue"));
        }
        if let Some(inputs) = step.get("inputs").and_then(Value::as_object) {
            for (port, reference) in inputs {
                let Some(reference) = reference.as_str() else {
                    return Err(format!("input {port} is not a reference string"));
                };
                if let Some(rest) = reference.strip_prefix("step:") {
                    let Some((from, _)) = rest.split_once('.') else {
                        return Err(format!("input {port}: \"{reference}\" has no port"));
                    };
                    if !seen.iter().any(|s| s == from) {
                        return Err(format!("input {port} reads step {from}, which is not defined before it"));
                    }
                } else if !reference.starts_with("card:") {
                    return Err(format!("input {port}: \"{reference}\" is neither step: nor card:"));
                }
            }
        }
        seen.push(id.to_string());
    }
    Ok(())
}

/// Ask the model for a plan and return one only if it survives every check.
pub fn plan(store: &Shared, task: &Value, task_id: &str) -> Result<Value, String> {
    if !llm::enabled(store) {
        return Err("the model is switched off in settings".into());
    }
    let provider_id = llm::active_provider_id(store).unwrap_or_else(|| "anthropic".into());
    let provider = llm::provider(&provider_id).ok_or_else(|| format!("unknown provider {provider_id}"))?;
    let model = llm::model_of(store, provider);
    let (known, lines) = catalogue_brief(store, 60);
    let lang = task.get("lang").and_then(Value::as_str).unwrap_or("en");
    let guidance = crate::geokg_skills::task_brief(task, lang, 1800);
    let reply = llm::chat(store, &provider_id, &model, &system_prompt(&lines, &guidance), &user_prompt(task))?;
    let answer = parse_reply(&reply).ok_or_else(|| "the model did not answer with a JSON object".to_string())?;
    structurally_plausible(&answer, &known)?;

    let steps = answer.get("steps").cloned().unwrap_or(json!([]));
    let plan = json!({
        "id": gh_core::new_id("plan"),
        "origin": "llm",
        "attempt": 1,
        "taskId": task_id,
        "steps": steps,
        "assumptions": [],
        "rationale": answer.get("why").and_then(Value::as_str).unwrap_or(""),
        "by": { "provider": provider_id, "model": model },
    });
    // The last word belongs to the validator: a plan the rules reject is not a plan.
    let report = crate::validator::validate_plan(store, &plan, Some(task));
    if report.get("ok").and_then(Value::as_bool) != Some(true) {
        let reasons: Vec<String> = report
            .get("issues")
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .filter(|i| i.get("severity").and_then(Value::as_str) == Some("error"))
                    .filter_map(|i| i.get("message").and_then(Value::as_str).map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        return Err(format!("the proposed plan does not validate: {}", reasons.join("; ")));
    }
    Ok(json!({ "plan": plan, "report": report }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plan_naming_a_card_that_does_not_exist_is_refused() {
        let known = vec!["gc:data/a".to_string()];
        let plan = json!({ "steps": [{ "id": "s1", "cardId": "gc:data/nope", "inputs": {} }] });
        let error = structurally_plausible(&plan, &known).unwrap_err();
        assert!(error.contains("not in the catalogue"));
    }

    #[test]
    fn a_step_reading_a_later_step_is_refused() {
        let known = vec!["gc:data/a".to_string(), "gc:operator/b".to_string()];
        let plan = json!({ "steps": [
            { "id": "s1", "cardId": "gc:operator/b", "inputs": { "x": "step:s2.out" } },
            { "id": "s2", "cardId": "gc:data/a", "inputs": {} }
        ]});
        let error = structurally_plausible(&plan, &known).unwrap_err();
        assert!(error.contains("not defined before it"));
    }

    #[test]
    fn step_ids_must_be_ordered() {
        let known = vec!["gc:data/a".to_string()];
        let plan = json!({ "steps": [{ "id": "first", "cardId": "gc:data/a", "inputs": {} }] });
        assert!(structurally_plausible(&plan, &known).is_err());
    }

    #[test]
    fn a_well_formed_proposal_passes() {
        let known = vec!["gc:data/a".to_string(), "gc:operator/b".to_string()];
        let plan = json!({ "steps": [
            { "id": "s1", "cardId": "gc:data/a", "inputs": {} },
            { "id": "s2", "cardId": "gc:operator/b", "inputs": { "in": "step:s1.out" } }
        ]});
        assert!(structurally_plausible(&plan, &known).is_ok());
    }

    #[test]
    fn the_planner_prompt_carries_geokg_guidance_only_when_present() {
        let cards = vec!["- gc:data/a [data] in() out()".to_string()];
        let bare = system_prompt(&cards, "");
        assert!(!bare.contains("GeoKG field guidance"), "{bare}");
        let guided = system_prompt(
            &cards,
            "Methods:\n- Exposure overlay: people where the hazard reaches.",
        );
        assert!(guided.contains("GeoKG field guidance"), "{guided}");
        assert!(guided.contains("Exposure overlay"), "{guided}");
        assert!(guided.contains("gc:data/a"), "the card catalogue stays in the prompt");
    }
}
