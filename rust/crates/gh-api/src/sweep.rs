//! Parameter sweeps: one plan, many values — `sweepItems()` from `server/jobs.ts`.
//!
//! A sweep is how a question like "same map for 2019, 2020, 2021" becomes three
//! runs that can be compared. Each item is a *fresh copy* of the task and plan
//! with exactly one thing changed, so the runs differ only by the swept value —
//! that is what makes comparing them fair.
//!
//! Two ways to vary, the same two the TypeScript server supports:
//!
//! * `year`: the task's period becomes that year (`2020-01-01…2020-12-31`);
//! * `param:<step>.<name>`: one step's parameter takes the value, keeping the
//!   parameter's existing type (a number stays a number).
//!
//! Varying by place needs the gazetteer, which this build does not have; asking
//! for it says so rather than producing identical items.

use serde_json::{json, Value};

/// One run of the sweep: the label the board shows, and its own task and plan.
#[derive(Clone)]
pub struct Item {
    pub label: String,
    pub task: Value,
    pub plan: Value,
}

fn hash_label(text: &str) -> String {
    // A stable short digest: the same value always produces the same id, so
    // re-running a sweep does not create duplicates that look different.
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(text.as_bytes());
    digest
        .iter()
        .take(4)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// `sweepItems()`: one item per value, each with its own copy.
pub fn items(plan: &Value, task: &Value, vary: &str, values: &[Value]) -> Result<Vec<Item>, String> {
    if values.is_empty() {
        return Err("values are required".into());
    }
    if values.len() > 40 {
        return Err("at most 40 values per sweep".into());
    }
    let mut out = Vec::new();
    for value in values {
        let mut task = task.clone();
        let mut plan = plan.clone();

        if vary == "year" {
            let year = value
                .as_i64()
                .or_else(|| value.as_str().and_then(|s| s.parse::<i64>().ok()))
                .ok_or_else(|| format!("year {value} is not a year"))?;
            if !(1900..=2100).contains(&year) {
                return Err(format!("year {year} is not a year"));
            }
            let id = task.get("id").and_then(Value::as_str).unwrap_or("task").to_string();
            task["id"] = json!(format!("{id}.y{year}"));
            task["time"] = json!({
                "value": { "start": format!("{year}-01-01"), "end": format!("{year}-12-31") },
                "status": "explicit",
                "source": "user",
                "blocking": false,
            });
        } else if let Some(spec) = vary.strip_prefix("param:") {
            let (step_id, name) = spec
                .split_once('.')
                .ok_or_else(|| format!("vary must be \"param:<step>.<name>\", got \"{vary}\""))?;
            let steps = plan
                .get_mut("steps")
                .and_then(Value::as_array_mut)
                .ok_or_else(|| "the plan has no steps".to_string())?;
            let step = steps
                .iter_mut()
                .find(|s| s.get("id").and_then(Value::as_str) == Some(step_id))
                .ok_or_else(|| format!("no step {step_id} for {vary}"))?;
            let params = step
                .get_mut("params")
                .and_then(Value::as_object_mut)
                .cloned()
                .map(|m| json!(m))
                .unwrap_or_else(|| json!({}));
            let Some(current) = params.get(name).cloned() else {
                return Err(format!("step {step_id} has no parameter \"{name}\""));
            };
            let typed = if current.is_number() {
                // Keep the shape the plan already has: "5 classes" must stay an
                // integer, not become 5.0 which a card may reject.
                let as_i64 = value
                    .as_i64()
                    .or_else(|| value.as_str().and_then(|s| s.parse::<i64>().ok()));
                if let (true, Some(integer)) = (current.is_i64() || current.is_u64(), as_i64) {
                    json!(integer)
                } else {
                    let number = value
                        .as_f64()
                        .or_else(|| value.as_str().and_then(|s| s.parse::<f64>().ok()))
                        .ok_or_else(|| format!("{name} is a number; \"{value}\" is not"))?;
                    json!(number)
                }
            } else if current.is_boolean() {
                json!(value.as_bool().unwrap_or(false))
            } else if current.is_string() {
                json!(value.as_str().map(str::to_string).unwrap_or_else(|| value.to_string()))
            } else {
                value.clone()
            };
            let mut updated = params.as_object().cloned().unwrap_or_default();
            updated.insert(name.to_string(), typed);
            step["params"] = Value::Object(updated);
            let id = task.get("id").and_then(Value::as_str).unwrap_or("task").to_string();
            task["id"] = json!(format!("{id}.{}", hash_label(&value.to_string())));
        } else {
            return Err(format!(
                "cannot vary {vary}; use \"year\" or \"param:<step>.<name>\" (place sweeps need the gazetteer, which this build does not have)"
            ));
        }

        let plan_id = plan.get("id").and_then(Value::as_str).unwrap_or("plan").to_string();
        plan["id"] = json!(format!("{plan_id}.{}", hash_label(&format!("{vary}={}", value))));
        out.push(Item {
            label: format!("{}={value}", vary.strip_prefix("param:").unwrap_or(vary)),
            task,
            plan,
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan() -> Value {
        json!({
            "id": "plan_1",
            "origin": "template",
            "attempt": 1,
            "assumptions": [],
            "steps": [{ "id": "s1", "cardId": "gc:data/worldpop-2020", "inputs": {}, "params": { "year": 2020 } }]
        })
    }

    fn task() -> Value {
        json!({
            "id": "task_1",
            "time": { "value": null, "status": "assumption", "source": "default", "blocking": false }
        })
    }

    #[test]
    fn a_year_sweep_sets_the_period_and_keeps_the_plan() {
        let items = items(&plan(), &task(), "year", &[json!(2019), json!(2020)]).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].task["time"]["value"]["start"], "2019-01-01");
        assert_eq!(items[0].task["time"]["status"], "explicit");
        assert_ne!(items[0].plan["id"], items[1].plan["id"], "each item has its own plan id");
        assert_eq!(items[0].label, "year=2019");
    }

    #[test]
    fn a_param_sweep_keeps_the_parameter_type() {
        let sweep = items(&plan(), &task(), "param:s1.year", &[json!(2015)]).unwrap();
        assert_eq!(sweep[0].plan["steps"][0]["params"]["year"], 2015);
        assert!(sweep[0].plan["steps"][0]["params"]["year"].is_number());
        let from_string = items(&plan(), &task(), "param:s1.year", &[json!("2015")]).unwrap();
        assert!(
            from_string[0].plan["steps"][0]["params"]["year"].is_number(),
            "a numeric param stays numeric"
        );
    }

    #[test]
    fn bad_inputs_are_refused_with_a_reason() {
        assert!(items(&plan(), &task(), "year", &[json!(1850)]).is_err());
        assert!(items(&plan(), &task(), "year", &[json!("not a year")]).is_err());
        assert!(items(&plan(), &task(), "param:s9.year", &[json!(2020)]).is_err());
        assert!(items(&plan(), &task(), "place", &[json!("Kenya")]).is_err());
        assert!(items(&plan(), &task(), "year", &[]).is_err());
    }

    #[test]
    fn the_same_value_always_produces_the_same_plan_id() {
        let first = items(&plan(), &task(), "year", &[json!(2020)]).unwrap();
        let second = items(&plan(), &task(), "year", &[json!(2020)]).unwrap();
        assert_eq!(first[0].plan["id"], second[0].plan["id"], "ids must be stable across runs");
    }
}