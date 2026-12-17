//! Model-assisted interpretation: the rules parse, and a configured model may
//! fill the gaps the rules left open.
//!
//! The division of authority is deliberate and is the whole design:
//!
//! * the **rules** decide what the user said explicitly — a goal they named, an
//!   area they drew, a period they typed is never overridden by a model;
//! * the **model** may turn an assumption or a missing field into a concrete
//!   value (a place name into a box, "last year" into dates), and say why;
//! * everything the model contributes is marked `source: "llm"` and listed in
//!   `interpretation.applied`, so a plan can be traced back to who decided what;
//! * if the model is unreachable, slow, or answers with something that is not
//!   the agreed JSON, the task stays exactly as the rules left it — a failed
//!   refinement must never produce a worse task than no refinement.
//!
//! This is a subset of the TypeScript interpreter (no gazetteer lookups, no
//! composite questions, no follow-ups); what it does it does under the same
//! contract, and it says so in `interpretation.by`.

use serde_json::{json, Value};

use crate::llm;
use crate::store::Shared;

/// The goals a task could be about, as short lines the model can choose from.
fn candidate_goals(store: &Shared, limit: usize) -> Vec<(String, String)> {
    // The static goal catalogue plus the goals open data cards create. (This used
    // to read state.extra["goals"], which is not where goals live — the model got an
    // empty list and could never name a goal or criteria.)
    crate::knowledge::goal_choices(store)
        .iter()
        .filter_map(|goal| {
            let id = goal.get("id").and_then(Value::as_str)?;
            let label = goal
                .get("label")
                .and_then(|l| l.get("en"))
                .and_then(Value::as_str)
                .unwrap_or(id);
            Some((id.to_string(), label.to_string()))
        })
        .take(limit)
        .collect()
}

/// The expert fields the model may name, as id + label lines.
fn candidate_experts(store: &Shared) -> Vec<(String, String)> {
    let state = store.lock();
    state
        .extra
        .get("expertSkills")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|skill| {
                    let id = skill.get("id").and_then(Value::as_str)?;
                    let label = skill
                        .get("name")
                        .and_then(|n| n.get("en"))
                        .and_then(Value::as_str)
                        .unwrap_or(id);
                    Some((id.to_string(), label.to_string()))
                })
                .collect()
        })
        .unwrap_or_default()
}

fn system_prompt(goals: &[(String, String)], experts: &[(String, String)]) -> String {
    let goal_lines = goals
        .iter()
        .map(|(id, label)| format!("- {id}: {label}"))
        .collect::<Vec<_>>()
        .join("\n");
    let expert_lines = experts
        .iter()
        .map(|(id, label)| format!("- {id}: {label}"))
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        r#"You read a geospatial analysis request and answer with one JSON object, nothing else.

Fields:
  "goal"    one id from the list below, or null when none fits
  "criteria" array of {{"goal": goal id, "direction": "high"|"low"}} when several indicators
             are combined to rank or select zones (e.g. "sites where slope is low and
             population is high"); empty otherwise
  "field"   one id from the expert list below, or null when none fits
  "area"    {{"name": string, "bbox": [west, south, east, north]}} or null
  "period"  {{"start": "YYYY-MM-DD", "end": "YYYY-MM-DD"}} or null
  "outputs" array of {{"semantic": string, "form": "map"|"table"|"chart"|"report"|"number"}}
  "assumptions" array of short sentences explaining anything you had to decide

Rules:
- Never invent an area the user did not name or draw; use null instead.
- A study area of China includes mainland China, Hong Kong, Macao and Taiwan. Use the gazetteer group iso:CHN,TWN,HKG,MAC (countries CHN, HKG, MAC, TWN) for ADM and boundary data; never omit the four parts.
- A bbox must be real geography; west < east, south < north, degrees.
- Only use a goal id from the list; if nothing fits, use null.
- A request such as "where is suitable for X" / "X 选址" / "什么地方适合 X" with no
  indicator named is a multi-criteria site selection: name the field expert whose
  profile defines what X needs, and list the criteria that profile calls for in
  "criteria". Leave "goal" null in that case — the platform derives the ranking goal
  from the criteria.
- "field" only from the expert list, or null.
- Keep assumptions to what you actually decided, one sentence each.

Goals:
{goal_lines}

Expert fields:
{expert_lines}"#
    )
}

/// What the rules already know, in the user message: the model should fill gaps,
/// not repeat work.
fn user_prompt(task: &Value, utterance: &str) -> String {
    let status_of = |field: &str| {
        task.get(field)
            .and_then(|f| f.get("status"))
            .and_then(Value::as_str)
            .unwrap_or("missing")
            .to_string()
    };
    let area = task
        .get("area")
        .and_then(|a| a.get("value"))
        .filter(|v| !v.is_null())
        .map(|v| v.to_string())
        .unwrap_or_else(|| "null".into());
    format!(
        "Request: {utterance}\n\nWhat the rules already established:\n\
         - goal: {} (status: {})\n\
         - area: {area} (status: {})\n\
         - time: {} (status: {})\n\n\
         Fill only what is missing or assumed. Answer with the JSON object.",
        task.get("goal")
            .and_then(|g| g.get("value"))
            .map(|v| v.to_string())
            .unwrap_or_else(|| "null".into()),
        status_of("goal"),
        status_of("area"),
        task.get("time")
            .and_then(|t| t.get("value"))
            .map(|v| v.to_string())
            .unwrap_or_else(|| "null".into()),
        status_of("time"),
    )
}

/// Strip the code fences models like to add, then parse. A reply that is not a
/// JSON object is a failure, not something to salvage with regexes.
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
    serde_json::from_str::<Value>(body.trim())
        .ok()
        .filter(Value::is_object)
}

fn valid_bbox(value: &Value) -> Option<Value> {
    let list = value.as_array()?;
    if list.len() != 4 {
        return None;
    }
    let numbers: Vec<f64> = list.iter().filter_map(Value::as_f64).collect();
    if numbers.len() != 4 {
        return None;
    }
    let [west, south, east, north] = [numbers[0], numbers[1], numbers[2], numbers[3]];
    let in_range = (-180.0..=180.0).contains(&west)
        && (-180.0..=180.0).contains(&east)
        && (-90.0..=90.0).contains(&south)
        && (-90.0..=90.0).contains(&north);
    (in_range && west < east && south < north).then(|| json!(numbers))
}

fn valid_date(value: &Value) -> Option<String> {
    let text = value.as_str()?;
    // ISO date, and parseable by chrono — "2024-13-45" is not a period.
    let date = chrono::NaiveDate::parse_from_str(text, "%Y-%m-%d").ok()?;
    Some(date.format("%Y-%m-%d").to_string())
}

fn is_open(field: Option<&Value>) -> bool {
    // A value that came from a resolver is not a guess: the gazetteer and the
    // last run's selection both carry machine-readable keys (a place id, a list
    // of ISO codes), and a model echoing them back would only lose them.
    if matches!(
        field.and_then(|f| f.get("source")).and_then(Value::as_str),
        Some("gazetteer") | Some("selection") | Some("user")
    ) {
        return false;
    }
    match field.and_then(|f| f.get("status")).and_then(Value::as_str) {
        Some("explicit") => false,
        Some("assumption") => true,
        Some("missing") | Some("needs_input") => true,
        None => true,
        _ => true,
    }
}

/// Apply a validated model answer to a rules task.
///
/// Public so the merge can be tested without a network: the interesting part is
/// which fields the model is allowed to touch.
pub fn merge(task: &mut Value, answer: &Value, goals: &[String], experts: &[String]) -> Vec<String> {
    let mut applied: Vec<String> = Vec::new();

    // The field: an expert id from the offered list becomes the task's expertise.
    if let Some(field) = answer.get("field").and_then(Value::as_str) {
        if experts.iter().any(|e| e == field) {
            task["expertise"] = json!([field]);
            applied.push("field".into());
        }
    }

    // Several indicators combined into a ranking: the platform's multi-criteria goal.
    // (TS builds this from `criteria` in compositeFromCriteria; here the model's
    // criteria are kept on the task, so the planner can plan the ranking.)
    let criteria: Vec<Value> = answer
        .get("criteria")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|entry| {
                    let goal = entry.get("goal").and_then(Value::as_str)?;
                    let direction = entry.get("direction").and_then(Value::as_str)?;
                    if !goals.iter().any(|g| g == goal) || !matches!(direction, "high" | "low") {
                        return None;
                    }
                    Some(json!({ "goal": goal, "direction": direction }))
                })
                .collect()
        })
        .unwrap_or_default();
    if criteria.len() >= 2 && is_open(task.get("goal")) {
        task["goal"] = json!({
            "value": "composite.score",
            "status": "assumption",
            "source": "llm",
            "blocking": false,
            "note": { "en": "Read as a multi-criteria ranking of the areas.", "zh-CN": "按多准则区域排名理解。" },
        });
        task["composite"] = json!({
            "value": { "criteria": criteria },
            "status": "assumption",
            "source": "llm",
            "blocking": false,
            "note": { "en": "Criteria read from the request; check them.", "zh-CN": "由请求读出的准则，请核对。" },
        });
        applied.push("goal".into());
        applied.push("criteria".into());
    }

    // The goal: only when the rules did not bind one, and only an offered id.
    if is_open(task.get("goal")) {
        if let Some(goal) = answer.get("goal").and_then(Value::as_str) {
            if goals.iter().any(|g| g == goal) {
                task["goal"] = json!({
                    "value": goal,
                    "status": "assumption",
                    "source": "llm",
                    "blocking": false,
                    "note": { "en": "Chosen by the model from the request.", "zh-CN": "由模型根据请求选定。" },
                });
                applied.push("goal".into());
            }
        }
    }

    // The area: only when the rules have none, and only a real box.
    if is_open(task.get("area")) {
        let candidate = answer.get("area").cloned().unwrap_or(Value::Null);
        if let (Some(name), Some(bbox)) = (
            candidate.get("name").and_then(Value::as_str),
            candidate.get("bbox").and_then(valid_bbox),
        ) {
            task["area"] = json!({
                "value": { "name": name, "bbox": bbox },
                "status": "assumption",
                "source": "llm",
                "blocking": false,
                "note": { "en": "Located by the model from the request; check the box.", "zh-CN": "由模型根据请求定位，请核对范围。" },
            });
            applied.push("area".into());
        }
    }

    // The period: only when open, and only two parseable dates in order.
    if is_open(task.get("time")) {
        let period = answer.get("period").cloned().unwrap_or(Value::Null);
        if let (Some(start), Some(end)) = (
            period.get("start").and_then(valid_date),
            period.get("end").and_then(valid_date),
        ) {
            if start <= end {
                task["time"] = json!({
                    "value": { "start": start, "end": end },
                    "status": "assumption",
                    "source": "llm",
                    "blocking": false,
                    "note": { "en": "Period read by the model from the request.", "zh-CN": "由模型从请求中解析的时段。" },
                });
                applied.push("time".into());
            }
        }
    }

    // Outputs: only when the rules produced none, and only known forms.
    let outputs_empty = task
        .get("outputs")
        .and_then(|o| o.get("value"))
        .and_then(Value::as_array)
        .map(|list| list.is_empty())
        .unwrap_or(true);
    if outputs_empty {
        if let Some(list) = answer.get("outputs").and_then(Value::as_array) {
            let forms = ["map", "table", "chart", "report", "number"];
            let cleaned: Vec<Value> = list
                .iter()
                .filter_map(|item| {
                    let semantic = item.get("semantic").and_then(Value::as_str)?;
                    let form = item.get("form").and_then(Value::as_str)?;
                    forms.contains(&form).then(|| json!({ "semantic": semantic, "form": form }))
                })
                .take(6)
                .collect();
            if !cleaned.is_empty() {
                task["outputs"] = json!({
                    "value": cleaned,
                    "status": "assumption",
                    "source": "llm",
                    "blocking": false,
                    "note": { "en": "Outputs proposed by the model.", "zh-CN": "由模型建议的结果形式。" },
                });
                applied.push("outputs".into());
            }
        }
    }

    if !applied.is_empty() {
        // Plain sentences, as the workbench renders them (`<li>{x}</li>`):
        // wrapping them as {en: text} objects crashes the page ("Objects are not
        // valid as a React child (found: object with keys {en})"). The TS
        // interpretation keeps these as string[] too.
        let notes: Vec<Value> = answer
            .get("assumptions")
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .filter_map(Value::as_str)
                    .take(8)
                    .map(|text| json!(text))
                    .collect()
            })
            .unwrap_or_default();
        task["interpretation"] = json!({
            "by": "llm",
            "assumptions": notes,
            "checks": ["goal:catalogue", "area:bbox", "time:iso"],
            "applied": applied,
        });
    }
    applied
}

/// Refine a rules task with the configured model.
///
/// Returns the applied field names; the task is edited in place. An error means
/// the caller keeps the rules task as it was and records the reason.
pub fn refine(store: &Shared, task: &mut Value, utterance: &str) -> Result<Vec<String>, String> {
    if !llm::enabled(store) {
        return Err("the model is switched off in settings".into());
    }
    let provider_id = llm::active_provider_id(store).unwrap_or_else(|| "anthropic".into());
    let provider = llm::provider(&provider_id)
        .ok_or_else(|| format!("unknown provider {provider_id}"))?;
    let model = llm::model_of(store, provider);
    let goals = candidate_goals(store, 400);
    let id_list: Vec<String> = goals.iter().map(|(id, _)| id.clone()).collect();
    let experts = candidate_experts(store);
    let expert_ids: Vec<String> = experts.iter().map(|(id, _)| id.clone()).collect();
    let reply = llm::chat(
        store,
        provider_id.as_str(),
        &model,
        &system_prompt(&goals, &experts),
        &user_prompt(task, utterance),
    )?;
    let answer = parse_reply(&reply).ok_or_else(|| "the model did not answer with a JSON object".to_string())?;
    Ok(merge(task, &answer, &id_list, &expert_ids))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rules_task() -> Value {
        json!({
            "id": "task_1",
            "goal": { "value": null, "status": "missing", "blocking": true },
            "area": { "value": null, "status": "missing", "blocking": true },
            "time": { "value": null, "status": "assumption", "source": "default", "blocking": false },
            "outputs": { "value": [], "status": "missing", "blocking": false },
            "interpretation": { "by": "rules", "assumptions": [], "checks": [] },
        })
    }

    #[test]
    fn the_model_fills_a_missing_area_and_records_that_it_did() {
        let mut task = rules_task();
        let answer = json!({
            "goal": null,
            "area": { "name": "Wuhan", "bbox": [113.7, 29.9, 114.6, 30.9] },
            "period": null,
            "outputs": [],
            "assumptions": ["Read 'Wuhan' as the prefecture-level city."],
        });
        let applied = merge(&mut task, &answer, &[], &[]);
        assert_eq!(applied, vec!["area".to_string()]);
        assert_eq!(task["area"]["value"]["name"], "Wuhan");
        assert_eq!(task["area"]["source"], "llm");
        assert_eq!(task["area"]["blocking"], false);
        assert_eq!(task["interpretation"]["by"], "llm");
        assert_eq!(task["interpretation"]["applied"][0], "area");
        // The page renders these as children of a list item: they must be strings,
        // not {en: text} objects.
        assert_eq!(task["interpretation"]["assumptions"][0], "Read 'Wuhan' as the prefecture-level city.");
    }

    #[test]
    fn a_site_selection_becomes_a_multi_criteria_ranking() {
        let mut task = rules_task();
        let answer = json!({
            "goal": null,
            "area": null,
            "period": null,
            "outputs": [],
            "field": "commercial-real-estate",
            "criteria": [
                { "goal": "indicator.slope", "direction": "low" },
                { "goal": "indicator.population_density", "direction": "high" }
            ],
            "assumptions": ["Read as a site selection."],
        });
        let applied = merge(
            &mut task,
            &answer,
            &["composite.score".to_string(), "indicator.slope".to_string(), "indicator.population_density".to_string()],
            &["commercial-real-estate".to_string()],
        );
        assert!(applied.contains(&"criteria".to_string()), "{applied:?}");
        assert_eq!(task["goal"]["value"], "composite.score");
        assert_eq!(task["goal"]["blocking"], false);
        assert_eq!(task["expertise"][0], "commercial-real-estate");
        assert_eq!(task["composite"]["value"]["criteria"].as_array().unwrap().len(), 2);
        assert_eq!(task["composite"]["value"]["criteria"][0]["goal"], "indicator.slope");
    }

    #[test]
    fn the_model_is_offered_the_real_goal_catalogue() {
        let store = crate::store::SharedState::new(
            gh_store::State::fresh(),
            std::path::PathBuf::from("/tmp/nonexistent-interpret-test.json"),
        );
        let store = std::sync::Arc::new(store);
        let goals = candidate_goals(&store, 400);
        assert!(
            goals.iter().any(|(id, _)| id == "composite.score"),
            "the static goal catalogue must be visible to the model: {}",
            goals.len()
        );
        let experts = candidate_experts(&store);
        assert!(experts.iter().any(|(id, _)| id == "commercial-real-estate"));
    }

    #[test]
    fn a_gazetteer_area_is_not_open_for_the_model_to_redo() {
        let mut task = rules_task();
        task["area"] = json!({
            "value": { "name": "Wuhan", "place": "osm:R3076268", "bbox": [113.69, 29.97, 115.07, 31.36] },
            "status": "assumption", "source": "gazetteer", "blocking": false
        });
        let answer = json!({ "area": { "name": "Wuhan city", "bbox": [114.0, 30.0, 115.0, 31.0] } });
        let applied = merge(&mut task, &answer, &[], &[]);
        assert!(applied.is_empty(), "the model must not overwrite a resolved place");
        assert_eq!(task["area"]["value"]["place"], "osm:R3076268");
        assert_eq!(task["area"]["value"]["bbox"][1], 29.97, "the box is untouched");
    }

    #[test]
    fn a_selection_area_is_not_open_for_the_model_to_redo() {
        let mut task = rules_task();
        task["area"] = json!({
            "value": { "name": "Six countries", "countries": ["ETH", "KEN"], "bbox": [33.9, -4.7, 41.9, 5.5] },
            "status": "assumption", "source": "selection", "blocking": false
        });
        let answer = json!({ "area": { "name": "East Africa", "bbox": [34.0, -5.0, 42.0, 6.0] } });
        assert!(merge(&mut task, &answer, &[], &[]).is_empty());
        assert_eq!(task["area"]["value"]["countries"][1], "KEN", "the ISO list must survive");
    }

    #[test]
    fn an_explicit_value_is_never_overridden() {
        let mut task = rules_task();
        task["area"] = json!({
            "value": { "name": "Drawn box", "bbox": [1.0, 2.0, 3.0, 4.0] },
            "status": "explicit", "source": "user", "blocking": false
        });
        let answer = json!({ "area": { "name": "Elsewhere", "bbox": [10.0, 10.0, 20.0, 20.0] } });
        let applied = merge(&mut task, &answer, &[], &[]);
        assert!(applied.is_empty());
        assert_eq!(task["area"]["value"]["name"], "Drawn box");
        assert_eq!(task["interpretation"]["by"], "rules");
    }

    #[test]
    fn impossible_geography_and_dates_are_refused() {
        let mut task = rules_task();
        // west > east, latitude out of range, a date that does not exist.
        let answer = json!({
            "area": { "name": "Broken", "bbox": [120.0, 10.0, 100.0, 95.0] },
            "period": { "start": "2024-13-45", "end": "2024-01-01" },
        });
        let applied = merge(&mut task, &answer, &[], &[]);
        assert!(applied.is_empty(), "nothing invalid may be applied");
        assert!(task["area"]["value"].is_null());
        assert!(task["time"]["value"].is_null());
    }

    #[test]
    fn a_goal_outside_the_offered_list_is_ignored() {
        let mut task = rules_task();
        let answer = json!({ "goal": "made.up.goal" });
        let applied = merge(&mut task, &answer, &["indicator.population".to_string()], &[]);
        assert!(applied.is_empty());

        let answer = json!({ "goal": "indicator.population" });
        let applied = merge(&mut task, &answer, &["indicator.population".to_string()], &[]);
        assert_eq!(applied, vec!["goal".to_string()]);
        assert_eq!(task["goal"]["source"], "llm");
    }

    #[test]
    fn a_fenced_reply_is_read_but_prose_is_not() {
        assert!(parse_reply("```json\n{\"goal\": null}\n```").is_some());
        assert!(parse_reply("{\"goal\": null}").is_some());
        assert!(parse_reply("Sure! Here is the JSON: none").is_none());
        assert!(parse_reply("[1,2,3]").is_none(), "an object is required");
    }
}