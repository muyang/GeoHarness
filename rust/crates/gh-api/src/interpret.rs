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
//! The Rust interpreter covers the task-building path and the model-first
//! branches for follow-ups, multi-task parts, query/retrieval (through
//! `crate::intent`), clarification and view-only changes, including a previous
//! run's selected zones.

use serde_json::{json, Value};

use crate::llm;
use crate::places;
use crate::planner::{self, MapContext};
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

fn model_first_system_prompt(goals: &[(String, String)], experts: &[(String, String)]) -> String {
    let goal_lines = goals
        .iter()
        .filter(|(id, _)| !id.starts_with("composite."))
        .map(|(id, label)| format!("- {id}: {label}"))
        .collect::<Vec<_>>()
        .join("\n");
    let expert_lines = experts
        .iter()
        .map(|(id, label)| format!("- {id}: {label}"))
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        r#"You are the task interpreter of GeoHarness, a geospatial analysis agent used by GIS analysts.
Read the user's request and answer with one JSON object, nothing else.

Fields:
  "kind"        "new" for a new computation on data (including a different question after
                a previous task);
                "follow_up" for a variation or completion of the previous task (other area, period,
                    count, indicator, or the part it was missing);
                "view_only" when only how the current result is shown changes (e.g. "only show these
                    on the map"), nothing is recomputed; only valid with a previous task;
                "clarify" when a decision that would change the result is missing and cannot
                    reasonably be assumed;
                "query" for a question answered from knowledge or platform lists, with no computation
                    on data (definitions, which countries belong to a group, how something works,
                    what a result means);
                "retrieval" when the user asks what data, layers, operators or models exist
  "topic"       for query or retrieval: what is asked about, as short search words in English
                (e.g. "Belt and Road countries", "rainfall data Kenya"); otherwise empty
  "question"    for clarify: the one question to ask the user, in the user's language; otherwise empty
  "canonical"   the request restated as one complete standalone question in English, keeping every
                explicit constraint (area, zone level, period, top-N, result form, indicator direction).
                For a follow-up, include the previous task's context so the restatement stands alone
  "parts"       only when the message asks several separate questions: each restated as a standalone
                question in English; otherwise empty. Several indicators combined in one ranking are
                criteria, not separate parts.
  "goal"        one goal id from the list below, or "unknown"; use "criteria" when several indicators
                are combined to rank or select zones
  "criteria"    array of {{"goal": goal id, "direction": "high"|"low"}} for combined indicators;
                otherwise empty
  "area"        {{"kind": "place"|"region"|"group"|"countries"|"previous_area"|"previous_selection"|"none",
                 "name": string, "countries": [ISO3 codes]}}; kind "none" when no area is named.
                 previous_area reuses the previous task's area; previous_selection reuses the zones the
                 previous answer selected; use them only for a follow-up.
                 For a named place, province, city or district give "name" (and leave
                 countries empty); use countries only for an explicit list or for a
                 country group the gazetteer does not know
  "level"       "auto"|"country"|"province"|"district": the zones the result is given for
  "field"       one id from the expert list below, or "none"
  "select"      {{"rule": "none"|"top_n"|"bottom_n"|"top_share", "value": number}}
  "assumptions" array of short sentences explaining assumptions you had to make

Rules:
- Read meaning, not keywords. Choose what the user actually asks for; use the reference reading only
  when the request is clear and the reference agrees.
- Use goal ids from the list only. A ratio of two indicators ("hospitals per 100,000 people"), a change
  between periods, a trend or a multi-criteria ranking has no single goal: name the combined goal's
  indicators in "criteria" and leave "goal" as "unknown".
- Never invent a place the user did not name or that the reference did not resolve.
- A study area of China includes mainland China, Hong Kong, Macao and Taiwan: use the gazetteer group
  iso:CHN,TWN,HKG,MAC and never omit the four parts from ADM or boundary data.
- Keep explicit constraints exactly: a year, a top-N, a zone level, an output form, a low/high direction.
- A change or trend of one indicator is still one goal; put the indicator in "goal".
- Put parts only for genuinely separate questions; do not split one combined ranking, change or trend
  into parts.
- Use "kind": "new" for a new computation. Use "follow_up" when the message varies or completes the
  previous task; restate the whole follow-up task in "canonical", including what it keeps from the
  previous task. Use "view_only" only when the result itself would not change. Use "clarify" only when
  no reasonable default exists and the choice would change the result. Use "query" for a definition or
  a question answerable from knowledge or the platform's lists; use "retrieval" for a search for data,
  layers, operators or models. Questions that do not ask for a data computation must not get "new".

Goals (ids for this platform):
{goal_lines}

Expert fields:
{expert_lines}"#
    )
}

/// A model-first message can be a task, a view-only change, a clarification, or
/// a question/search answered without a task.
#[derive(Debug, Clone)]
pub enum BuiltMessage {
    Task { task: Value, follow_up: bool },
    Parts(Vec<Value>),
    View,
    Clarify(String),
    Answer { intent: String, topic: String },
}

fn model_first_followup_user_prompt(
    utterance: &str,
    rules: &Value,
    previous: &Value,
    history: &[Value],
    selection: Option<&crate::selection::Selection>,
) -> String {
    let reference = json!({
        "goal": rules.pointer("/goal/value").cloned().unwrap_or(Value::Null),
        "area": rules.pointer("/area/value").cloned().unwrap_or(Value::Null),
        "time": rules.pointer("/time/value").cloned().unwrap_or(Value::Null),
    });
    let recent: Vec<String> = history
        .iter()
        .rev()
        .take(12)
        .rev()
        .filter_map(|turn| {
            let role = turn.get("role").and_then(Value::as_str)?;
            let text = turn.get("text").and_then(Value::as_str)?;
            Some(format!(
                "{}: {}",
                if role == "user" { "User" } else { "Agent" },
                text.chars().take(500).collect::<String>()
            ))
        })
        .collect();
    let selected = selection
        .map(|selection| {
            let mut parts: Vec<String> = Vec::new();
            if !selection.countries.is_empty() {
                parts.push(format!("ISO3: {}", selection.countries.join(", ")));
            }
            if let Some(bbox) = selection.bbox {
                parts.push(format!("bbox: {bbox:?}"));
            }
            if let Some(from) = &selection.from {
                parts.push(format!("from: {from}"));
            }
            format!("## Zones the previous answer selected\n{}", parts.join("; "))
        })
        .unwrap_or_default();
    format!(
        "## Conversation so far\n{}\n\n## Previous task\n{}\n\n{}\n## What keyword rules read in the latest message alone (often wrong for follow-ups)\n{}\n\n## Latest message\n{}\n\nAnswer with the JSON object.",
        if recent.is_empty() { "(none)".to_string() } else { recent.join("\n") },
        previous,
        selected,
        reference,
        utterance
    )
}

/// Build a follow-up task from the model's standalone restatement, carrying the
/// previous task's area when the restatement leaves it open. A composite
/// previous goal is rebuilt only when the rules still read a composite from the
/// restatement; a single indicator may not silently replace a ratio or trend.
fn build_model_first_followup(
    store: &Shared,
    previous: &Value,
    utterance: &str,
    map: &MapContext,
    lang: &str,
    selection: Option<&crate::selection::Selection>,
    reply: &Value,
) -> Option<BuiltMessage> {
    let prev_goal = previous
        .pointer("/goal/value")
        .and_then(Value::as_str)
        .unwrap_or("");
    if prev_goal.is_empty() {
        return None;
    }
    let prev_composite = prev_goal.starts_with("composite.");
    let (_, goal_ids) = model_first_goal_ids(store);
    // Multi-criteria goals need the full guard set; leave those to the rules.
    if !prev_composite && model_criteria(reply, &goal_ids).len() >= 2 {
        return None;
    }
    let canonical = reply
        .get("canonical")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(utterance)
        .to_string();
    let model_goal = reply
        .get("goal")
        .and_then(Value::as_str)
        .filter(|g| goal_ids.iter().any(|id| id == g))
        .map(str::to_string);
    let goal = model_goal.clone().unwrap_or_else(|| prev_goal.to_string());
    let mut task = if prev_composite {
        // A ratio/change/trend must remain one; parse the model's standalone
        // restatement with the rules instead of letting its single goal drop it.
        let parsed = planner::parse_task_rules(store, &canonical, map, Some(lang));
        if !parsed
            .pointer("/goal/value")
            .and_then(Value::as_str)
            .map(|g| g.starts_with("composite."))
            .unwrap_or(false)
        {
            return None;
        }
        parsed
    } else {
        planner::parse_task_rules_goal(store, &canonical, map, Some(lang), &goal)
    };
    if task
        .pointer("/goal/value")
        .map(Value::is_null)
        .unwrap_or(true)
    {
        return None;
    }
    let _ = places::fill_area(store, &mut task, &canonical, lang);
    let area_kind = reply
        .pointer("/area/kind")
        .and_then(Value::as_str)
        .unwrap_or("");
    // "The same area as before" is a choice the model can make explicitly; the
    // canonical restatement normally already carries the place.
    let area_open = task
        .pointer("/area/value")
        .map(Value::is_null)
        .unwrap_or(true)
        || matches!(
            task.pointer("/area/source").and_then(Value::as_str),
            Some("default")
        );
    let selection_area = if area_kind == "previous_selection" {
        let picked = selection?;
        Some(crate::selection::area(store, picked, lang)?)
    } else {
        None
    };
    if let Some(area) = selection_area {
        task["area"] = area;
        if let Some(picked) = selection {
            task["selectionFrom"] = json!({
                "card": picked.from,
                "countries": picked.countries,
            });
        }
    } else if area_kind == "previous_area" || area_open {
        if let Some(area) = previous.get("area") {
            task["area"] = area.clone();
        }
    } else if let Some(area) = model_area(store, utterance, map, reply, lang) {
        task["area"] = area;
    }
    // A period explicitly set for the previous task is context the restatement
    // should carry; when the restatement names none, the model's field is the
    // authority (it would have asked for the previous period in "canonical").
    if task
        .pointer("/time/value")
        .map(Value::is_null)
        .unwrap_or(true)
    {
        if let Some(time) = previous.get("time") {
            task["time"] = time.clone();
        }
    }
    // Preserve parameters the new wording did not mention.
    if task
        .pointer("/params/value")
        .and_then(Value::as_object)
        .map(|p| p.is_empty())
        .unwrap_or(true)
    {
        if let Some(params) = previous.get("params") {
            task["params"] = params.clone();
        }
    }
    if let Some(field) = reply.get("field").and_then(Value::as_str) {
        let experts = candidate_experts(store);
        if experts.iter().any(|(id, _)| id == field) {
            task["expertise"] = json!([field]);
        } else if let Some(expertise) = previous.get("expertise") {
            task["expertise"] = expertise.clone();
        }
    } else if let Some(expertise) = previous.get("expertise") {
        task["expertise"] = expertise.clone();
    }
    if let Some(level) = reply.get("level").and_then(Value::as_str) {
        let group_by = match level {
            "country" => Some("admin.boundary.l0"),
            "province" => Some("admin.boundary.l1"),
            _ => None,
        };
        if let Some(group_by) = group_by {
            if let Some(outputs) = task.pointer_mut("/outputs/value").and_then(Value::as_array_mut) {
                for output in outputs {
                    if output.get("groupBy").is_some() {
                        output["groupBy"] = json!(group_by);
                    }
                }
            }
        }
    }
    task["id"] = json!(gh_core::new_id("task"));
    task["lang"] = json!(lang);
    task["utterance"] = json!(format!(
        "{} → {}",
        previous.get("utterance").and_then(Value::as_str).unwrap_or(""),
        utterance
    ));
    task["followUp"] = json!(true);
    let mut applied: Vec<Value> = vec![json!("canonical")];
    if !prev_composite && model_goal.is_some() {
        applied.push(json!("goal"));
    }
    if area_kind == "previous_area" || area_kind == "previous_selection" {
        applied.push(json!("area"));
    }
    let assumptions: Vec<Value> = reply
        .get("assumptions")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(Value::as_str).take(8).map(|s| json!(s)).collect())
        .unwrap_or_default();
    task["interpretation"] = json!({
        "by": "llm",
        "canonical": canonical,
        "assumptions": assumptions,
        "checks": ["model-first", "follow_up", "goal:catalogue", "area:gazetteer"],
        "applied": applied,
    });
    Some(BuiltMessage::Task { task, follow_up: true })
}

/// Build a non-task branch or a task from the model reply, without previous-run
/// selection context.
pub fn build_model_first_message(
    store: &Shared,
    utterance: &str,
    map: &MapContext,
    lang: &str,
    rules: &Value,
    previous: Option<&Value>,
    reply: &Value,
) -> Option<BuiltMessage> {
    build_model_first_message_with_selection(store, utterance, map, lang, rules, previous, None, reply)
}

/// Build a non-task branch or a task from the model reply, with the countries
/// the previous answer selected when the reply asks for `previous_selection`.
pub fn build_model_first_message_with_selection(
    store: &Shared,
    utterance: &str,
    map: &MapContext,
    lang: &str,
    rules: &Value,
    previous: Option<&Value>,
    selection: Option<&crate::selection::Selection>,
    reply: &Value,
) -> Option<BuiltMessage> {
    let kind = reply.get("kind").and_then(Value::as_str).unwrap_or("new");
    if kind == "view_only" {
        return previous.map(|_| BuiltMessage::View);
    }
    if kind == "clarify" {
        let question = reply.get("question").and_then(Value::as_str).unwrap_or("").trim();
        if !question.is_empty() {
            return Some(BuiltMessage::Clarify(question.to_string()));
        }
        return None;
    }
    if kind == "query" || kind == "retrieval" {
        return Some(BuiltMessage::Answer {
            intent: kind.to_string(),
            topic: reply.get("topic").and_then(Value::as_str).unwrap_or("").trim().to_string(),
        });
    }
    if let Some(items) = reply.get("parts").and_then(Value::as_array) {
        if (2..=6).contains(&items.len()) {
            let mut parts: Vec<Value> = Vec::new();
            for item in items {
                let Some(question) = item
                    .as_str()
                    .map(str::trim)
                    .filter(|question| !question.is_empty())
                else {
                    continue;
                };
                let mut part = planner::parse_task_rules(store, question, map, Some(lang));
                let _ = places::fill_area(store, &mut part, question, lang);
                part["interpretation"] = json!({
                    "by": "llm",
                    "canonical": question,
                    "assumptions": [],
                    "checks": ["model-first", "part"],
                    "applied": ["canonical"],
                });
                parts.push(part);
            }
            let with_goal = parts
                .iter()
                .filter(|part| {
                    part.pointer("/goal/value")
                        .map(Value::is_string)
                        .unwrap_or(false)
                })
                .count();
            if parts.len() >= 2 && with_goal >= 2 {
                return Some(BuiltMessage::Parts(parts));
            }
        }
    }
    if kind == "new" {
        return build_model_first(store, utterance, map, lang, rules, reply)
            .map(|task| BuiltMessage::Task { task, follow_up: false });
    }
    if kind == "follow_up" {
        if let Some(previous) = previous {
            return build_model_first_followup(store, previous, utterance, map, lang, selection, reply);
        }
        return None;
    }
    None
}

/// Ask the configured model to read a message first, then either build a new
/// task or return the view / clarification / answer branch it identified.
pub fn model_first_message(
    store: &Shared,
    utterance: &str,
    map: &MapContext,
    lang: &str,
    rules: &Value,
    previous: Option<&Value>,
    history: &[Value],
    selection: Option<&crate::selection::Selection>,
) -> Result<Option<BuiltMessage>, String> {
    if !llm::enabled(store) {
        return Err("the model is switched off in settings".into());
    }
    let provider_id = llm::active_provider_id(store).unwrap_or_else(|| "anthropic".into());
    let provider = llm::provider(&provider_id).ok_or_else(|| format!("unknown provider {provider_id}"))?;
    let model = llm::model_of(store, provider);
    let (goals, _) = model_first_goal_ids(store);
    let experts = candidate_experts(store);
    let user = match previous {
        Some(previous) => model_first_followup_user_prompt(utterance, rules, previous, history, selection),
        None => model_first_user_prompt(utterance, rules),
    };
    let reply = llm::chat(
        store,
        provider_id.as_str(),
        &model,
        &model_first_system_prompt(&goals, &experts),
        &user,
    )?;
    let answer = parse_reply(&reply).ok_or_else(|| "the model did not answer with a JSON object".to_string())?;
    Ok(build_model_first_message_with_selection(
        store, utterance, map, lang, rules, previous, selection, &answer,
    ))
}

fn model_first_user_prompt(utterance: &str, rules: &Value) -> String {
    let goal = rules.get("goal").and_then(|g| g.get("value")).cloned().unwrap_or(Value::Null);
    let criteria: Vec<Value> = rules
        .get("composite")
        .and_then(|c| c.get("value"))
        .and_then(|c| c.get("criteria"))
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|c| {
                    Some(json!({
                        "goal": c.get("goal").cloned()?,
                        "direction": c.get("direction").cloned()?,
                    }))
                })
                .collect()
        })
        .unwrap_or_default();
    let area = rules.get("area").and_then(|a| a.get("value")).cloned().unwrap_or(Value::Null);
    let time = rules.get("time").and_then(|t| t.get("value")).cloned().unwrap_or(Value::Null);
    let reference = json!({ "goal": goal, "criteria": criteria, "area": area, "time": time });
    format!(
        "## Latest message\n{utterance}\n\n## Reference reading by keyword rules (may be wrong; use when the request is clear)\n{reference}\n\nAnswer with the JSON object."
    )
}

fn model_first_goal_ids(store: &Shared) -> (Vec<(String, String)>, Vec<String>) {
    let goals: Vec<(String, String)> = candidate_goals(store, 400)
        .into_iter()
        .filter(|(id, _)| !id.starts_with("composite."))
        .collect();
    let ids: Vec<String> = goals.iter().map(|(id, _)| id.clone()).collect();
    (goals, ids)
}

fn model_criteria(reply: &Value, goal_ids: &[String]) -> Vec<(String, String)> {
    reply
        .get("criteria")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|entry| {
                    let goal = entry.get("goal").and_then(Value::as_str)?;
                    let direction = entry.get("direction").and_then(Value::as_str)?;
                    if !goal_ids.iter().any(|id| id == goal) || !matches!(direction, "high" | "low") {
                        return None;
                    }
                    Some((goal.to_string(), direction.to_string()))
                })
                .collect()
        })
        .unwrap_or_default()
}

fn model_area(store: &Shared, utterance: &str, map: &MapContext, reply: &Value, lang: &str) -> Option<Value> {
    // A drawn box stands unless the user named another place in the message.
    if map.bbox.is_some() {
        return None;
    }
    let area = reply.get("area")?;
    let kind = area.get("kind").and_then(Value::as_str).unwrap_or("");
    if kind == "none" || kind.is_empty() {
        return None;
    }
    let name = area.get("name").and_then(Value::as_str).unwrap_or("").trim();
    let mut codes: Vec<String> = area
        .get("countries")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(Value::as_str)
                .map(|c| c.trim().to_uppercase())
                .filter(|c| c.len() == 3 && c.chars().all(|x| x.is_ascii_uppercase()))
                .collect()
        })
        .unwrap_or_default();
    if codes.iter().any(|c| c == "CHN") {
        for extra in ["HKG", "MAC", "TWN"] {
            if !codes.iter().any(|c| c == extra) {
                codes.push(extra.to_string());
            }
        }
    }
    let by_name = || -> Option<Value> {
        if name.is_empty() {
            return None;
        }
        let mut probe = json!({
            "area": { "value": null, "status": "missing", "blocking": true },
            "outputs": { "value": [] }
        });
        if places::fill_area(store, &mut probe, name, lang).is_some() {
            return probe.get("area").cloned();
        }
        // A group of countries the gazetteer knows only by name.
        if let Ok(found) = places::find(store, name) {
            if let Some(place) = found.into_iter().find(|p| p.get("bbox").is_some()) {
                let mut area_value = json!({
                    "name": name,
                    "place": place.get("key").cloned().unwrap_or(Value::Null),
                    "bbox": place.get("bbox").cloned().unwrap_or(Value::Null),
                });
                if let Some(iso3) = place.get("iso3") {
                    area_value["iso3"] = iso3.clone();
                }
                return Some(json!({
                    "value": area_value,
                    "status": "assumption",
                    "source": "llm",
                    "blocking": false,
                    "note": { "en": "Area read by the model from the request.", "zh-CN": "模型从请求中读出的范围。" },
                }));
            }
        }
        None
    };
    // A place name is the precise thing (Selangor is a state, Wuhan a city);
    // country codes are the fallback, not an override. Only an explicit country
    // list or an unnamed list resolves by its codes first.
    if kind != "countries" && !name.is_empty() {
        if let Some(area) = by_name() {
            return Some(area);
        }
    }
    if !codes.is_empty() {
        let key = format!("iso:{}", codes.join(","));
        if let Ok(Some(place)) = places::get(store, &key) {
            let mut value = json!({
                "name": if name.is_empty() { key.clone() } else { name.to_string() },
                "place": key,
                "countries": codes,
            });
            if let Some(bbox) = place.get("bbox") {
                value["bbox"] = bbox.clone();
            }
            return Some(json!({
                "value": value,
                "status": "assumption",
                "source": "llm",
                "blocking": false,
                "note": {
                    "en": "Area read by the model from the request; the country members come from the gazetteer, or from the model when the list is not known to it.",
                    "zh-CN": "模型从请求中读出的范围；国家成员来自地名库，若地名库不认识该列表则来自模型。",
                },
            }));
        }
    }
    if !name.is_empty() {
        if let Some(area) = by_name() {
            return Some(area);
        }
    }
    let _ = utterance;
    None
}

/// Build a task from a model-first reply. Pure (no network) so it can be tested
/// with a fixed reply. Returns None when the reply is not a new computation or
/// cannot be checked against the catalogue, so the caller keeps the rules task.
pub fn build_model_first(
    store: &Shared,
    utterance: &str,
    map: &MapContext,
    lang: &str,
    rules: &Value,
    reply: &Value,
) -> Option<Value> {
    let kind = reply.get("kind").and_then(Value::as_str).unwrap_or("new");
    if !matches!(kind, "new" | "") {
        return None;
    }
    let (_, goal_ids) = model_first_goal_ids(store);
    let canonical = reply
        .get("canonical")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(utterance)
        .to_string();
    let criteria = model_criteria(reply, &goal_ids);
    let goal = reply
        .get("goal")
        .and_then(Value::as_str)
        .filter(|g| goal_ids.iter().any(|id| id == g))
        .map(str::to_string);
    let rules_goal = rules
        .get("goal")
        .and_then(|g| g.get("value"))
        .and_then(Value::as_str)
        .unwrap_or("");
    // A ratio/change/trend recognized by the rules is not something the model's
    // single goal should drop (the TypeScript interpreter has the same guard).
    let rules_change = rules
        .pointer("/composite/value/criteria")
        .and_then(Value::as_array)
        .map(|list| list.iter().any(|criterion| criterion.get("change").is_some()))
        .unwrap_or(false);
    // The outer rules + gazetteer have already resolved the study area from the
    // user's own words. That resolution is the checked one (and, for China, the
    // four-part group); the model may only supply an area when it is missing or
    // still the platform default. This keeps a model's hallucinated sub-place
    // (e.g. Hong Kong for "China") from shrinking the study area.
    let trusted_area = rules
        .pointer("/area/value/bbox")
        .map(|bbox| !bbox.is_null())
        .unwrap_or(false)
        && !matches!(
            rules.pointer("/area/source").and_then(Value::as_str),
            Some("default") | Some("llm") | None
        );
    if rules_goal.starts_with("composite.") && (rules_goal != "composite.score" || rules_change) {
        let mut kept = rules.clone();
        if let Some(interpretation) = kept.get_mut("interpretation") {
            interpretation["applied"] = json!(["model-first:rules-guard"]);
        }
        return Some(kept);
    }
    let mut task = if criteria.len() >= 2 {
        let mut task = planner::composite_from_criteria(store, &canonical, map, Some(lang), &criteria)?;
        if let Some((rule, n)) = planner::top_n_select(utterance) {
            if let Some(composite) = task.get_mut("composite").and_then(|c| c.get_mut("value")) {
                if composite.get("select").is_none() {
                    composite["select"] = json!({ "rule": rule, "value": n });
                }
            }
        }
        task
    } else if let Some(goal) = goal.as_deref() {
        planner::parse_task_rules_goal(store, &canonical, map, Some(lang), goal)
    } else {
        return None;
    };
    if task
        .pointer("/goal/value")
        .map(Value::is_null)
        .unwrap_or(true)
    {
        return None;
    }
    let _ = places::fill_area(store, &mut task, &canonical, lang);
    let mut applied: Vec<Value> = vec![json!("canonical")];
    if criteria.len() >= 2 {
        applied.push(json!("criteria"));
    } else if goal.is_some() {
        applied.push(json!("goal"));
    }
    if trusted_area {
        task["area"] = rules["area"].clone();
    } else if let Some(area) = model_area(store, utterance, map, reply, lang) {
        task["area"] = area;
        applied.push(json!("area"));
    }
    if let Some(level) = reply.get("level").and_then(Value::as_str) {
        let group_by = match level {
            "country" => Some("admin.boundary.l0"),
            "province" => Some("admin.boundary.l1"),
            _ => None,
        };
        if let Some(group_by) = group_by {
            if let Some(outputs) = task.pointer_mut("/outputs/value").and_then(Value::as_array_mut) {
                for output in outputs {
                    if output.get("groupBy").is_some() {
                        output["groupBy"] = json!(group_by);
                    }
                }
            }
            applied.push(json!("level"));
        }
    }
    if let Some(field) = reply.get("field").and_then(Value::as_str) {
        let experts = candidate_experts(store);
        if experts.iter().any(|(id, _)| id == field) {
            task["expertise"] = json!([field]);
            applied.push(json!("field"));
        }
    }
    task["utterance"] = json!(utterance);
    let assumptions: Vec<Value> = reply
        .get("assumptions")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(Value::as_str).take(8).map(|s| json!(s)).collect())
        .unwrap_or_default();
    task["interpretation"] = json!({
        "by": "llm",
        "canonical": canonical,
        "assumptions": assumptions,
        "checks": ["model-first", "goal:catalogue", "area:gazetteer"],
        "applied": applied,
    });
    Some(task)
}

/// Ask the configured model to read the request first, then build the task from
/// its restatement and checked fields. Returns None when the model does not
/// identify a new computation (or cannot be checked), so the caller may keep the
/// keyword reading.
pub fn model_first(
    store: &Shared,
    utterance: &str,
    map: &MapContext,
    lang: &str,
    rules: &Value,
) -> Result<Option<Value>, String> {
    if !llm::enabled(store) {
        return Err("the model is switched off in settings".into());
    }
    let provider_id = llm::active_provider_id(store).unwrap_or_else(|| "anthropic".into());
    let provider = llm::provider(&provider_id).ok_or_else(|| format!("unknown provider {provider_id}"))?;
    let model = llm::model_of(store, provider);
    let (goals, _) = model_first_goal_ids(store);
    let experts = candidate_experts(store);
    let reply = llm::chat(
        store,
        provider_id.as_str(),
        &model,
        &model_first_system_prompt(&goals, &experts),
        &model_first_user_prompt(utterance, rules),
    )?;
    let answer = parse_reply(&reply).ok_or_else(|| "the model did not answer with a JSON object".to_string())?;
    Ok(build_model_first(store, utterance, map, lang, rules, &answer))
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
    fn a_rules_composite_is_kept_over_model_criteria() {
        let store: Shared = std::sync::Arc::new(crate::store::SharedState::new(
            gh_store::State::fresh(),
            std::path::PathBuf::from("/tmp/nonexistent-model-first-composite-test.json"),
        ));
        let map = MapContext::default();
        let rules = json!({
            "id": "t_ratio", "goal": { "value": "composite.ratio" },
            "interpretation": { "by": "rules" }
        });
        let reply = json!({
            "kind": "new", "canonical": "hospitals per person",
            "goal": "unknown",
            "criteria": [
                { "goal": "indicator.hospitals", "direction": "high" },
                { "goal": "indicator.population", "direction": "high" }
            ]
        });
        let task = build_model_first(&store, "hospitals per 100000 people", &map, "en", &rules, &reply).expect("the rules composite");
        assert_eq!(task["goal"]["value"], "composite.ratio");
        assert_eq!(task["interpretation"]["by"], "rules");
        assert_eq!(task["interpretation"]["applied"][0], "model-first:rules-guard");
    }

    #[test]
    fn a_model_first_reply_builds_the_task_from_its_restatement() {
        let store: Shared = std::sync::Arc::new(crate::store::SharedState::new(
            gh_store::State::fresh(),
            std::path::PathBuf::from("/tmp/nonexistent-model-first-test.json"),
        ));
        let map = MapContext {
            bbox: Some([36.0, -2.0, 38.0, 0.0]),
            selection: Some("drawn".into()),
            iso3: Some("KEN".into()),
        };
        let rules = planner::parse_task_rules(&store, "elevation by province", &map, Some("en"));
        let reply = json!({
            "kind": "new",
            "canonical": "population by province",
            "goal": "indicator.population",
            "criteria": [],
            "area": { "kind": "place", "name": "Kenya", "countries": [] },
            "level": "province",
            "assumptions": ["The reference reading was replaced by the restatement."],
        });
        let task = build_model_first(&store, "population by province", &map, "en", &rules, &reply).expect("a task");
        assert_eq!(task["goal"]["value"], "indicator.population");
        assert_eq!(task["outputs"]["value"][0]["groupBy"], "admin.boundary.l1");
        assert_eq!(task["area"]["status"], "explicit");
        assert_eq!(task["interpretation"]["by"], "llm");
        assert_eq!(task["interpretation"]["canonical"], "population by province");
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
    fn a_model_first_reply_can_be_an_answer_a_clarification_or_a_view() {
        let store: Shared = std::sync::Arc::new(crate::store::SharedState::new(
            gh_store::State::fresh(),
            std::path::PathBuf::from("/tmp/nonexistent-model-first-branches.json"),
        ));
        let map = MapContext::default();
        let rules = rules_task();
        let answer = build_model_first_message(
            &store,
            "What is population density?",
            &map,
            "en",
            &rules,
            None,
            &json!({ "kind": "query", "topic": "population density" }),
        )
        .expect("an answer branch");
        match answer {
            BuiltMessage::Answer { intent, topic } => {
                assert_eq!(intent, "query");
                assert_eq!(topic, "population density");
            }
            other => panic!("expected an answer, got {other:?}"),
        }
        let clarify = build_model_first_message(
            &store,
            "Map the population",
            &map,
            "en",
            &rules,
            None,
            &json!({ "kind": "clarify", "question": "Which area?" }),
        )
        .expect("a clarification branch");
        assert!(matches!(clarify, BuiltMessage::Clarify(q) if q == "Which area?"));
        let prev = json!({ "id": "t_prev" });
        let view = build_model_first_message(
            &store,
            "only show these",
            &map,
            "en",
            &rules,
            Some(&prev),
            &json!({ "kind": "view_only" }),
        )
        .expect("a view branch");
        assert!(matches!(view, BuiltMessage::View));
    }

    #[test]
    fn a_model_first_follow_up_restates_the_previous_task() {
        let store: Shared = std::sync::Arc::new(crate::store::SharedState::new(
            gh_store::State::fresh(),
            std::path::PathBuf::from("/tmp/nonexistent-model-first-followup.json"),
        ));
        let map = MapContext::default();
        let rules = rules_task();
        let previous = json!({
            "id": "t_prev", "lang": "en", "utterance": "Population by district in Wuhan",
            "goal": { "value": "indicator.population", "status": "explicit", "source": "user", "blocking": false },
            "area": { "value": { "name": "Wuhan", "bbox": [113.6967, 29.9731, 115.0769, 31.3622] }, "status": "assumption", "source": "gazetteer", "blocking": false },
            "time": { "value": null, "status": "assumption", "source": "default", "blocking": false },
            "outputs": { "value": [], "status": "missing", "blocking": false },
            "params": { "value": {}, "status": "missing", "blocking": false },
        });
        let reply = json!({
            "kind": "follow_up",
            "canonical": "Population by district in Wuhan for 2020",
            "goal": "indicator.population",
            "criteria": [],
            "area": { "kind": "previous_area", "name": "", "countries": [] },
            "level": "auto",
            "assumptions": ["Only the period changes."],
        });
        let built = build_model_first_message(&store, "now only for 2020", &map, "en", &rules, Some(&previous), &reply)
            .expect("a follow-up task");
        match built {
            BuiltMessage::Task { task, follow_up } => {
                assert!(follow_up);
                assert_eq!(task["goal"]["value"], "indicator.population");
                assert_eq!(task["time"]["value"]["start"], "2020-01-01");
                assert_eq!(task["area"]["value"]["name"], "Wuhan");
                assert_eq!(task["interpretation"]["by"], "llm");
                assert_eq!(task["utterance"], "Population by district in Wuhan → now only for 2020");
            }
            other => panic!("expected a follow-up task, got {other:?}"),
        }
    }

    #[test]
    fn a_model_first_follow_up_keeps_a_composite_ratio() {
        let store: Shared = std::sync::Arc::new(crate::store::SharedState::new(
            gh_store::State::fresh(),
            std::path::PathBuf::from("/tmp/nonexistent-model-first-followup-ratio.json"),
        ));
        let map = MapContext::default();
        let rules = rules_task();
        let previous = json!({
            "id": "t_prev", "lang": "en", "utterance": "hospitals per 100,000 people by county in Kenya",
            "goal": { "value": "composite.ratio", "status": "explicit", "source": "user", "blocking": false },
            "area": { "value": { "name": "Kenya", "bbox": [33.9, -4.7, 41.9, 5.0] }, "status": "assumption", "source": "gazetteer", "blocking": false },
            "time": { "value": null, "status": "assumption", "source": "default", "blocking": false },
            "outputs": { "value": [], "status": "missing", "blocking": false },
            "params": { "value": {}, "status": "missing", "blocking": false },
        });
        let reply = json!({
            "kind": "follow_up",
            "canonical": "hospitals per 100,000 people by county in Kenya for 2020",
            "goal": "unknown",
            "criteria": [],
            "area": { "kind": "previous_area", "name": "", "countries": [] },
            "level": "auto",
            "assumptions": [],
        });
        let built = build_model_first_message(&store, "now only for 2020", &map, "en", &rules, Some(&previous), &reply)
            .expect("a composite follow-up");
        match built {
            BuiltMessage::Task { task, follow_up } => {
                assert!(follow_up);
                assert_eq!(task["goal"]["value"], "composite.ratio");
                assert_eq!(task["area"]["value"]["name"], "Kenya");
                assert_eq!(task["time"]["value"]["start"], "2020-01-01");
            }
            other => panic!("expected a composite follow-up, got {other:?}"),
        }
    }

    #[test]
    fn a_new_task_after_a_previous_task_is_not_made_a_follow_up() {
        let store: Shared = std::sync::Arc::new(crate::store::SharedState::new(
            gh_store::State::fresh(),
            std::path::PathBuf::from("/tmp/nonexistent-model-first-new-in-conversation.json"),
        ));
        let map = MapContext {
            bbox: Some([36.0, -2.0, 38.0, 0.0]),
            selection: Some("drawn".into()),
            iso3: Some("KEN".into()),
        };
        let rules = planner::parse_task_rules(&store, "elevation by province", &map, Some("en"));
        let reply = json!({
            "kind": "new",
            "canonical": "population by province",
            "goal": "indicator.population",
            "criteria": [],
            "area": { "kind": "place", "name": "Kenya", "countries": [] },
            "level": "province",
            "assumptions": [],
        });
        let previous = json!({ "id": "t_previous", "goal": { "value": "indicator.elevation" } });
        let built = build_model_first_message(&store, "population by province", &map, "en", &rules, Some(&previous), &reply)
            .expect("a new task in the conversation");
        match built {
            BuiltMessage::Task { task, follow_up } => {
                assert!(!follow_up, "a new question is not a follow-up");
                assert_eq!(task["goal"]["value"], "indicator.population");
            }
            other => panic!("expected a new task, got {other:?}"),
        }
    }

    #[test]
    fn a_model_first_follow_up_can_reuse_the_selected_zones() {
        let store: Shared = std::sync::Arc::new(crate::store::SharedState::new(
            gh_store::State::fresh(),
            std::path::PathBuf::from("/tmp/nonexistent-model-first-selection.json"),
        ));
        let map = MapContext::default();
        let rules = rules_task();
        let previous = json!({
            "id": "t_prev", "lang": "en", "utterance": "Population of the selected countries",
            "goal": { "value": "indicator.population", "status": "explicit", "source": "user", "blocking": false },
            "area": { "value": { "name": "Previous extent", "bbox": [20.0, -10.0, 40.0, 10.0] }, "status": "assumption", "source": "selection", "blocking": false },
            "time": { "value": null, "status": "assumption", "source": "default", "blocking": false },
            "outputs": { "value": [], "status": "missing", "blocking": false },
            "params": { "value": {}, "status": "missing", "blocking": false },
        });
        let selection = crate::selection::Selection {
            countries: vec![],
            bbox: Some([30.0, -5.0, 35.0, 1.0]),
            from: Some("gc:data/run-output".into()),
        };
        let reply = json!({
            "kind": "follow_up",
            "canonical": "Population by district for 2020",
            "goal": "indicator.population",
            "criteria": [],
            "area": { "kind": "previous_selection", "name": "", "countries": [] },
            "level": "auto",
            "assumptions": [],
        });
        let built = build_model_first_message_with_selection(
            &store,
            "these countries in 2020",
            &map,
            "en",
            &rules,
            Some(&previous),
            Some(&selection),
            &reply,
        )
        .expect("a follow-up using the selection");
        match built {
            BuiltMessage::Task { task, follow_up } => {
                assert!(follow_up);
                assert_eq!(task["area"]["source"], "selection");
                assert_eq!(task["area"]["value"]["bbox"], json!([30.0, -5.0, 35.0, 1.0]));
                assert_eq!(task["selectionFrom"]["card"], "gc:data/run-output");
                assert_eq!(task["time"]["value"]["start"], "2020-01-01");
            }
            other => panic!("expected a selection follow-up, got {other:?}"),
        }
    }

    #[test]
    fn a_model_first_reply_can_split_separate_questions() {
        let store: Shared = std::sync::Arc::new(crate::store::SharedState::new(
            gh_store::State::fresh(),
            std::path::PathBuf::from("/tmp/nonexistent-model-first-parts.json"),
        ));
        let map = MapContext::default();
        let rules = rules_task();
        let reply = json!({
            "kind": "new",
            "canonical": "Population and elevation by province in Kenya",
            "parts": [
                "Population by province in Kenya",
                "Elevation by province in Kenya"
            ],
            "goal": "unknown",
            "criteria": [],
            "area": { "kind": "place", "name": "Kenya", "countries": [] },
            "level": "province",
            "assumptions": [],
        });
        let built = build_model_first_message(&store, "population and elevation in Kenya", &map, "en", &rules, None, &reply)
            .expect("two parts");
        match built {
            BuiltMessage::Parts(parts) => {
                assert_eq!(parts.len(), 2);
                assert!(parts.iter().all(|p| p["goal"]["value"].is_string()), "{parts:?}");
            }
            other => panic!("expected parts, got {other:?}"),
        }
    }

    #[test]
    fn a_fenced_reply_is_read_but_prose_is_not() {
        assert!(parse_reply("```json\n{\"goal\": null}\n```").is_some());
        assert!(parse_reply("{\"goal\": null}").is_some());
        assert!(parse_reply("Sure! Here is the JSON: none").is_none());
        assert!(parse_reply("[1,2,3]").is_none(), "an object is required");
    }
}