//! The updated GeoKG node's planning skills — `kg.resolve`, `kg.context` and
//! `kg.check` — behind fail-open wrappers.
//!
//! These skills are advisory. The node may be missing, older than the skills,
//! or down; every call here returns `None` (or an `available: false` check
//! object) instead of failing the chat, planner or review. Inputs and outputs
//! are capped and every wait is short so a slow node cannot hold a conversation
//! or a plan review open.
//!
//! The calls only engage when this deployment explicitly names its GeoKG node
//! (`GH_PEERS=geokg=…`, `GH_NODES` or `GEOKG_NODE_URL`). The built-in default
//! peers are a shared demo node: a test or an unconfigured process must not send
//! its text there just because a skill exists. The older `kg.link` path keeps its
//! previous default-peer behaviour.

use serde_json::{json, Value};

/// The node does not need a whole conversation, only the question and its
/// subject. Everything sent is capped at this many characters.
const MAX_INPUT_CHARS: usize = 1500;
/// Items kept from a list answer.
const MAX_ITEMS: usize = 8;
const RESOLVE_TIMEOUT_S: u64 = 3;
const CONTEXT_TIMEOUT_S: u64 = 4;
const CHECK_TIMEOUT_S: u64 = 4;

/// Whether a GeoKG node is named by this deployment's environment.
pub fn explicitly_configured() -> bool {
    if std::env::var("GEOKG_NODE_URL")
        .map(|value| !value.trim().is_empty())
        .unwrap_or(false)
    {
        return true;
    }
    if let Ok(peers) = std::env::var("GH_PEERS") {
        if peers.split(',').any(|entry| {
            entry
                .trim()
                .split_once('=')
                .map(|(id, url)| id.trim() == "geokg" && !url.trim().is_empty())
                .unwrap_or(false)
        }) {
            return true;
        }
    }
    if let Ok(nodes) = std::env::var("GH_NODES") {
        if let Ok(list) = serde_json::from_str::<Vec<Value>>(&nodes) {
            if list
                .iter()
                .any(|node| node.get("id").and_then(Value::as_str) == Some("geokg"))
            {
                return true;
            }
        }
    }
    false
}

fn node() -> Option<crate::node::Node> {
    if !explicitly_configured() {
        return None;
    }
    crate::node::find("geokg")
}

/// One `geo.execute` call, unwrapped to the node's output object. A missing
/// node, a refused call or a non-object answer is `None`.
fn call(skill: &str, params: Value, timeout_s: u64) -> Option<Value> {
    let node = node()?;
    let outcome = crate::node::execute_with_timeout(
        &node,
        json!({ "skill": skill, "params": params }),
        timeout_s,
    );
    if !outcome.ok {
        return None;
    }
    // The execute result is `{status, outputs}`. Do not unwrap an inner
    // `outputs` again: `kg.context` carries an `outputs` array of concept ids
    // inside its own output object.
    let outputs = outcome
        .result
        .get("outputs")
        .cloned()
        .unwrap_or_else(|| outcome.result.clone());
    outputs.is_object().then_some(outputs)
}

fn clip(text: &str, max: usize) -> String {
    let max = max.max(1);
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The node localizes some fields when `lang` is given and returns `{en, zh}`
/// objects when it is not; read either.
fn localized(value: &Value, zh: bool) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Object(map) => {
            let preferred: &[&str] = if zh { &["zh", "zh-CN"] } else { &["en"] };
            preferred
                .iter()
                .find_map(|key| map.get(*key).and_then(Value::as_str))
                .or_else(|| map.get("en").and_then(Value::as_str))
                .or_else(|| map.values().find_map(Value::as_str))
                .map(str::to_string)
        }
        _ => None,
    }
}

/// Deep-copy `value` with arrays truncated to `items`, strings to `text` and
/// nesting to `depth`. Nothing here can panic on unexpected node output.
fn bounded(value: &Value, items: usize, text: usize, depth: usize) -> Value {
    if depth == 0 {
        return match value {
            Value::String(s) => Value::String(clip(s, text)),
            _ => Value::Null,
        };
    }
    match value {
        Value::String(s) => Value::String(clip(s, text)),
        Value::Array(list) => Value::Array(
            list.iter()
                .take(items)
                .map(|entry| bounded(entry, items, text, depth - 1))
                .collect(),
        ),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(key, entry)| (key.clone(), bounded(entry, items, text, depth - 1)))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// Resolve named places and concepts. Output keeps the node's status, the
/// bounded mentions with their top candidates, and the words nobody knows.
pub fn resolve(text: &str) -> Option<Value> {
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    let raw = call(
        "kg.resolve",
        json!({ "q": clip(text, MAX_INPUT_CHARS) }),
        RESOLVE_TIMEOUT_S,
    )?;
    let mentions: Vec<Value> = raw
        .get("mentions")
        .and_then(Value::as_array)
        .map(|mentions| {
            mentions
                .iter()
                .take(MAX_ITEMS)
                .filter_map(|mention| {
                    let candidates: Vec<Value> = mention
                        .get("candidates")
                        .and_then(Value::as_array)
                        .map(|list| {
                            list.iter()
                                .take(3)
                                .map(|candidate| {
                                    let mut view = bounded(candidate, 4, 300, 3);
                                    if let Some(object) = view.as_object_mut() {
                                        object.retain(|key, _| {
                                            matches!(
                                                key.as_str(),
                                                "id" | "type"
                                                    | "name"
                                                    | "name_zh"
                                                    | "score"
                                                    | "reason"
                                                    | "keys"
                                                    | "country"
                                                    | "path"
                                                    | "path_zh"
                                                    | "population"
                                                    | "size"
                                                    | "point"
                                                    | "role"
                                                    | "status"
                                                    | "active"
                                            )
                                        });
                                    }
                                    view
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    let mut view = json!({
                        "text": mention.get("text").cloned().unwrap_or(Value::Null),
                        "status": mention.get("status").cloned().unwrap_or(Value::Null),
                        "at": mention.get("at").cloned().unwrap_or(Value::Null),
                        "candidates": candidates,
                    });
                    // An older link-shaped mention (the `kg.link` output, and
                    // what a stand-in node may answer to any skill) names its
                    // entity directly. Keep it so the caller can fall through.
                    if let Some(entity) = mention.get("entity") {
                        view["entity"] = bounded(entity, 4, 300, 3);
                    }
                    Some(view)
                })
                .collect()
        })
        .unwrap_or_default();
    let unmatched: Vec<Value> = raw
        .get("unmatched")
        .and_then(Value::as_array)
        .map(|list| list.iter().take(MAX_ITEMS).cloned().collect())
        .unwrap_or_default();
    Some(json!({
        "query": raw.get("query").cloned().unwrap_or(Value::Null),
        "status": raw.get("status").cloned().unwrap_or_else(|| json!("unknown")),
        "mentions": mentions,
        "unmatched": unmatched,
    }))
}

/// Knowledge to plan a task: the field guide, methods, cautions, parameters and
/// cases the node has for `text`, bounded. `outputs`/`inputs` are concept ids
/// (`population.exposed_count`, …) and `countries` are ISO3 codes.
pub fn context(
    text: &str,
    lang: &str,
    outputs: &[String],
    inputs: &[String],
    countries: &[String],
    max_chars: usize,
) -> Option<Value> {
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    let zh = lang.to_lowercase().starts_with("zh");
    // `kg.context` uses `max_chars` as an omission budget: too small a value
    // drops the field guide entirely (observed: a 2,979-character guide was
    // omitted at 3,000). Ask for the full default budget and cap what we keep
    // locally instead — the caller's `max_chars` is still honoured when the
    // context is rendered into a prompt or an answer.
    let _ = max_chars;
    let mut params = json!({
        "text": clip(text, MAX_INPUT_CHARS),
        "lang": if zh { "zh" } else { "en" },
        "max_chars": 4000,
    });
    if !outputs.is_empty() {
        params["outputs"] = json!(outputs.iter().take(8).cloned().collect::<Vec<_>>());
    }
    if !inputs.is_empty() {
        params["inputs"] = json!(inputs.iter().take(16).cloned().collect::<Vec<_>>());
    }
    if !countries.is_empty() {
        params["countries"] = json!(countries.iter().take(8).cloned().collect::<Vec<_>>());
    }
    let raw = call("kg.context", params, CONTEXT_TIMEOUT_S)?;
    let mut view = serde_json::Map::new();
    for key in [
        "outputs",
        "places",
        "concepts",
        "parameters",
        "cautions",
        "methods",
        "cases",
        "related",
        "guide",
        "conflicts",
        "unmatched",
        "omitted",
        "packs",
        "dataset",
    ] {
        if let Some(value) = raw.get(key) {
            let items = if key == "guide" { 1 } else { MAX_ITEMS };
            view.insert(key.to_string(), bounded(value, items, 1200, 4));
        }
    }
    Some(Value::Object(view))
}

/// The text a task is about, for `kg.context`/`kg.check`: the utterance, then
/// the fields the rules planner resolved, so a follow-up without an utterance
/// still names its subject.
fn task_text(task: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(utterance) = task.get("utterance").and_then(Value::as_str) {
        let utterance = utterance.trim();
        if !utterance.is_empty() {
            parts.push(utterance.to_string());
        }
    }
    if let Some(goal) = task.pointer("/goal/value").and_then(Value::as_str) {
        parts.push(format!("goal: {goal}"));
    }
    if let Some(area) = task.pointer("/area/value/name").and_then(Value::as_str) {
        parts.push(format!("area: {area}"));
    }
    if let Some(value) = task.get("time").and_then(|time| time.get("value")) {
        match value {
            Value::String(text) if !text.trim().is_empty() => {
                parts.push(format!("time: {}", text.trim()))
            }
            Value::Object(map) => {
                let start = map.get("start").and_then(Value::as_str);
                let end = map.get("end").and_then(Value::as_str);
                match (start, end) {
                    (Some(start), Some(end)) => parts.push(format!("time: {start}..{end}")),
                    (Some(start), None) => parts.push(format!("time: {start}")),
                    _ => {}
                }
            }
            _ => {}
        }
    }
    let outputs = task_semantics(task);
    if !outputs.is_empty() {
        parts.push(format!("outputs: {}", outputs.join(", ")));
    }
    clip(&parts.join("\n"), MAX_INPUT_CHARS)
}

/// The concept ids a task asks for, in order, without duplicates.
fn task_semantics(task: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(list) = task.pointer("/outputs/value").and_then(Value::as_array) {
        for criterion in list {
            let Some(semantic) = criterion.get("semantic").and_then(Value::as_str) else {
                continue;
            };
            let semantic = semantic.trim();
            if !semantic.is_empty() && !out.iter().any(|seen| seen == semantic) {
                out.push(semantic.to_string());
            }
        }
    }
    out
}

/// The ISO3 countries a task belongs to, from its area or selection.
fn task_countries(task: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push = |value: &str| {
        let value = value.trim();
        if value.len() == 3
            && value.chars().all(|c| c.is_ascii_alphabetic())
            && !out.iter().any(|seen| seen.eq_ignore_ascii_case(value))
        {
            out.push(value.to_uppercase());
        }
    };
    if let Some(iso3) = task.pointer("/area/value/iso3").and_then(Value::as_str) {
        push(iso3);
    }
    for pointer in ["/area/value/countries", "/selectionFrom/countries"] {
        if let Some(list) = task.pointer(pointer).and_then(Value::as_array) {
            for country in list.iter().filter_map(Value::as_str) {
                push(country);
            }
        }
    }
    if let Some(list) = task
        .pointer("/area/value/members")
        .and_then(Value::as_array)
    {
        for member in list {
            if let Some(iso3) = member
                .get("iso3")
                .or_else(|| member.get("code"))
                .and_then(Value::as_str)
            {
                push(iso3);
            }
        }
    }
    out
}

/// Knowledge for a parsed task, ready for the plan and review calls.
pub fn context_for_task(task: &Value, lang: &str, max_chars: usize) -> Option<Value> {
    let text = task_text(task);
    if text.trim().is_empty() {
        return None;
    }
    let outputs = task_semantics(task);
    let countries = task_countries(task);
    context(&text, lang, &outputs, &[], &countries, max_chars)
}

/// A compact, prompt-sized rendering of `kg.context`: the field guide, methods,
/// cautions, cases and related principles, most specific first. Empty when the
/// node answered with nothing relevant (a plain place question).
pub fn context_brief(context: &Value, lang: &str, max_chars: usize) -> String {
    let zh = lang.to_lowercase().starts_with("zh");
    let list = |key: &str| -> Vec<&Value> {
        context
            .get(key)
            .and_then(Value::as_array)
            .map(|items| items.iter().collect())
            .unwrap_or_default()
    };
    let mut sections: Vec<String> = Vec::new();

    if let Some(guide) = context.get("guide").filter(|guide| guide.is_object()) {
        let name = localized(guide.get("name").unwrap_or(&Value::Null), zh).unwrap_or_default();
        let body = localized(guide.get("body").unwrap_or(&Value::Null), zh).unwrap_or_default();
        let body = one_line(&body);
        if !name.is_empty() || !body.is_empty() {
            sections.push(format!(
                "{}: {}",
                if zh { "领域指南" } else { "Field guide" },
                if name.is_empty() {
                    clip(&body, 600)
                } else {
                    format!("{} — {}", clip(&name, 120), clip(&body, 600))
                }
            ));
        }
    }

    let mut methods: Vec<String> = Vec::new();
    for method in list("methods").into_iter().take(3) {
        let name = localized(method.get("name").unwrap_or(&Value::Null), zh).unwrap_or_default();
        let text = localized(method.get("text").unwrap_or(&Value::Null), zh).unwrap_or_default();
        if name.is_empty() && text.is_empty() {
            continue;
        }
        let text = one_line(&text);
        let mut line = format!("- {}", clip(&name, 120));
        if !text.is_empty() {
            line.push_str(&format!(": {}", clip(&text, 500)));
        }
        methods.push(line);
    }
    if !methods.is_empty() {
        sections.push(format!(
            "{}:\n{}",
            if zh { "方法" } else { "Methods" },
            methods.join("\n")
        ));
    }

    let mut cautions: Vec<String> = Vec::new();
    for caution in list("cautions").into_iter().take(3) {
        let name = localized(caution.get("name").unwrap_or(&Value::Null), zh).unwrap_or_default();
        let text = localized(caution.get("text").unwrap_or(&Value::Null), zh).unwrap_or_default();
        if name.is_empty() && text.is_empty() {
            continue;
        }
        let text = one_line(&text);
        let mut line = format!("- {}", clip(&name, 120));
        if !text.is_empty() {
            line.push_str(&format!(": {}", clip(&text, 400)));
        }
        cautions.push(line);
    }
    if !cautions.is_empty() {
        sections.push(format!(
            "{}:\n{}",
            if zh { "注意事项" } else { "Cautions" },
            cautions.join("\n")
        ));
    }

    let mut cases: Vec<String> = Vec::new();
    for case in list("cases").into_iter().take(2) {
        let name = localized(case.get("name").unwrap_or(&Value::Null), zh).unwrap_or_default();
        let summary =
            localized(case.get("summary").unwrap_or(&Value::Null), zh).unwrap_or_default();
        if name.is_empty() && summary.is_empty() {
            continue;
        }
        let summary = one_line(&summary);
        let mut line = format!("- {}", clip(&name, 120));
        if !summary.is_empty() {
            line.push_str(&format!(": {}", clip(&summary, 350)));
        }
        cases.push(line);
    }
    if !cases.is_empty() {
        sections.push(format!(
            "{}:\n{}",
            if zh { "案例" } else { "Case studies" },
            cases.join("\n")
        ));
    }

    let mut related: Vec<String> = Vec::new();
    for entry in list("related").into_iter().take(3) {
        let name = localized(entry.get("name").unwrap_or(&Value::Null), zh).unwrap_or_default();
        let text = localized(entry.get("text").unwrap_or(&Value::Null), zh).unwrap_or_default();
        if name.is_empty() && text.is_empty() {
            continue;
        }
        let text = one_line(&text);
        let mut line = format!("- {}", clip(&name, 120));
        if !text.is_empty() {
            line.push_str(&format!(": {}", clip(&text, 350)));
        }
        related.push(line);
    }
    if !related.is_empty() {
        sections.push(format!(
            "{}:\n{}",
            if zh {
                "相关原则/陷阱"
            } else {
                "Related principles and pitfalls"
            },
            related.join("\n")
        ));
    }

    let mut out = String::new();
    for section in sections {
        let separator = if out.is_empty() { "" } else { "\n\n" };
        let remaining = max_chars.saturating_sub(out.chars().count() + separator.chars().count());
        if remaining < 24 {
            break;
        }
        out.push_str(separator);
        if section.chars().count() > remaining {
            out.push_str(&clip(&section, remaining));
            break;
        }
        out.push_str(&section);
    }
    out
}

/// The plan-oriented guidance for the model's planner prompt, capped.
pub fn task_brief(task: &Value, lang: &str, max_chars: usize) -> String {
    let Some(context) = context_for_task(task, lang, 1800) else {
        return String::new();
    };
    context_brief(&context, lang, max_chars)
}

fn step_param(step: &Value) -> Value {
    json!({
        "id": step.get("id").cloned().unwrap_or(Value::Null),
        "card": step.get("card").or_else(|| step.get("cardId")).cloned().unwrap_or(Value::Null),
        "params": bounded(step.get("params").unwrap_or(&Value::Null), 8, 300, 3),
    })
}

/// Ask the node which known rules a plan breaks. `findings` are normalized to
/// plain string `text` in the requested language; the result is always marked
/// `advisory`.
pub fn check(
    text: &str,
    steps: &[Value],
    outputs: &[String],
    inputs: &[String],
    countries: &[String],
    lang: &str,
) -> Option<Value> {
    let mut params = json!({ "text": clip(text.trim(), MAX_INPUT_CHARS) });
    if !steps.is_empty() {
        params["steps"] = json!(steps.iter().take(16).map(step_param).collect::<Vec<_>>());
    }
    if !outputs.is_empty() {
        params["outputs"] = json!(outputs.iter().take(16).cloned().collect::<Vec<_>>());
    }
    if !inputs.is_empty() {
        params["inputs"] = json!(inputs.iter().take(16).cloned().collect::<Vec<_>>());
    }
    if !countries.is_empty() {
        params["countries"] = json!(countries.iter().take(8).cloned().collect::<Vec<_>>());
    }
    let raw = call("kg.check", params, CHECK_TIMEOUT_S)?;
    Some(normalize_check(&raw, lang))
}

fn check_note(zh: bool) -> &'static str {
    if zh {
        "仅供参考：这些发现不改变验收结论。"
    } else {
        "Advisory: these findings do not change the acceptance verdict."
    }
}

fn unavailable(lang: &str, reason: &str) -> Value {
    let zh = lang.to_lowercase().starts_with("zh");
    json!({
        "skill": "kg.check",
        "source": "geokg",
        "advisory": true,
        "available": false,
        "dataset": Value::Null,
        "packs": [],
        "counts": { "info": 0, "warning": 0, "error": 0 },
        "findings": [],
        "reason": reason,
        "note": check_note(zh),
    })
}

/// A stable, empty check object when the node cannot be asked. Never an error.
pub fn check_unavailable(lang: &str) -> Value {
    unavailable(lang, "the GeoKG node did not answer the plan check")
}

fn normalize_check(raw: &Value, lang: &str) -> Value {
    let zh = lang.to_lowercase().starts_with("zh");
    let mut findings: Vec<Value> = Vec::new();
    for finding in raw
        .get("findings")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(16)
    {
        if !finding.is_object() {
            continue;
        }
        let severity = finding
            .get("severity")
            .and_then(Value::as_str)
            .unwrap_or("info");
        let rule = finding.get("rule").and_then(Value::as_str).unwrap_or("");
        let name = finding.get("name").and_then(|value| localized(value, zh));
        let text = finding
            .get("message")
            .or_else(|| finding.get("text"))
            .or_else(|| finding.get("reason"))
            .and_then(|value| localized(value, zh))
            .unwrap_or_default();
        let steps: Vec<Value> = finding
            .get("steps")
            .and_then(Value::as_array)
            .map(|list| list.iter().take(8).cloned().collect())
            .unwrap_or_default();
        let sources: Vec<Value> = finding
            .get("sources")
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .take(4)
                    .map(|source| bounded(source, 4, 300, 2))
                    .collect()
            })
            .unwrap_or_default();
        findings.push(json!({
            "severity": severity,
            "rule": rule,
            "kind": finding.get("kind").cloned().unwrap_or(Value::Null),
            "name": name,
            "text": clip(&text, 900),
            "steps": steps,
            "step": finding.get("step").cloned().unwrap_or(Value::Null),
            "sources": sources,
            "status": finding.get("status").cloned().unwrap_or(Value::Null),
            "pack": finding.get("pack").cloned().unwrap_or(Value::Null),
        }));
    }
    let counts = raw
        .get("counts")
        .and_then(Value::as_object)
        .map(|counts| {
            json!({
                "info": counts.get("info").and_then(Value::as_u64).unwrap_or(0),
                "warning": counts.get("warning").and_then(Value::as_u64).unwrap_or(0),
                "error": counts.get("error").and_then(Value::as_u64).unwrap_or(0),
            })
        })
        .unwrap_or_else(|| {
            let count = |level: &str| {
                findings
                    .iter()
                    .filter(|finding| {
                        finding.get("severity").and_then(Value::as_str) == Some(level)
                    })
                    .count()
            };
            json!({
                "info": count("info"),
                "warning": count("warning"),
                "error": count("error"),
            })
        });
    let packs: Vec<Value> = raw
        .get("packs")
        .and_then(Value::as_array)
        .map(|list| list.iter().take(16).cloned().collect())
        .unwrap_or_default();
    json!({
        "skill": "kg.check",
        "source": "geokg",
        "advisory": true,
        "available": true,
        "dataset": raw.get("dataset").cloned().unwrap_or(Value::Null),
        "packs": packs,
        "counts": counts,
        "findings": findings,
        "note": check_note(zh),
    })
}

/// Rule-check a produced plan against the tasks's outputs and countries. The
/// caller decides where to attach the result; the review path uses
/// `readiness.geokgCheck`.
pub fn check_plan(task: &Value, plan: &Value, lang: &str) -> Value {
    if !explicitly_configured() {
        return unavailable(
            lang,
            "the GeoKG node is not configured for plan checks (name geokg in GH_PEERS)",
        );
    }
    if plan.is_null() || !plan.is_object() {
        return unavailable(lang, "there is no plan to check");
    }
    let text = task_text(task);
    let steps: Vec<Value> = plan
        .get("steps")
        .and_then(Value::as_array)
        .map(|list| list.iter().take(16).cloned().collect())
        .unwrap_or_default();
    let outputs = task_semantics(task);
    let countries = task_countries(task);
    match check(&text, &steps, &outputs, &[], &countries, lang) {
        Some(result) => result,
        None => unavailable(lang, "the GeoKG node did not answer the plan check"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(value: &Value) -> &str {
        value.as_str().unwrap_or("")
    }

    #[test]
    fn strings_are_clipped_on_character_boundaries() {
        let clipped = clip("洪水暴露人口统计", 4);
        assert_eq!(clipped.chars().count(), 4);
        assert!(clipped.ends_with('…'));
        assert_eq!(clip("短", 10), "短");
        assert_eq!(clip("anything", 1), "…");
    }

    #[test]
    fn bounded_drops_far_nesting_and_limits_lists() {
        let value = json!({
            "list": [1, 2, 3, 4, 5],
            "deep": { "a": { "b": { "c": { "d": "kept?" } } } },
            "text": "x".repeat(20)
        });
        let cut = bounded(&value, 2, 5, 2);
        assert_eq!(cut["list"].as_array().unwrap().len(), 2);
        assert!(cut["deep"]["a"]["b"].is_null());
        assert_eq!(text(&cut["text"]), "xxxx…");
    }

    #[test]
    fn localized_reads_strings_and_language_objects() {
        assert_eq!(localized(&json!("plain"), false).as_deref(), Some("plain"));
        assert_eq!(
            localized(&json!({ "en": "guide", "zh": "指南" }), false).as_deref(),
            Some("guide")
        );
        assert_eq!(
            localized(&json!({ "en": "guide", "zh": "指南" }), true).as_deref(),
            Some("指南")
        );
        assert_eq!(
            localized(&json!({ "zh-CN": "指南" }), true).as_deref(),
            Some("指南")
        );
    }

    #[test]
    fn a_check_finding_is_normalized_and_advisory() {
        let raw = json!({
            "findings": [{
                "rule": "geokg.analysis:principle.modelled_data",
                "kind": "principle",
                "severity": "warning",
                "steps": ["s1"],
                "name": { "en": "Modelled grids carry model error", "zh": "模型误差" },
                "message": { "en": "State the model.", "zh": "说明模型。" },
                "sources": [{ "id": "x", "title": "Curated", "tier": "UNVERIFIED" }],
                "status": "candidate",
                "pack": "geokg.analysis@0.1.0"
            }, "not an object", {
                "rule": "empty",
                "severity": "info",
                "text": "A text finding"
            }],
            "counts": { "info": 1, "warning": 1, "error": 0 },
            "dataset": "2026.12.3",
            "packs": ["geokg.analysis@0.1.0"]
        });
        let normalized = normalize_check(&raw, "zh");
        assert_eq!(normalized["advisory"], true);
        assert_eq!(normalized["available"], true);
        assert_eq!(normalized["dataset"], "2026.12.3");
        let findings = normalized["findings"].as_array().unwrap();
        assert_eq!(
            findings.len(),
            2,
            "malformed findings are skipped, not fatal"
        );
        assert_eq!(findings[0]["severity"], "warning");
        assert_eq!(findings[0]["name"], "模型误差");
        assert_eq!(findings[0]["text"], "说明模型。");
        assert_eq!(findings[0]["steps"][0], "s1");
        assert_eq!(findings[1]["text"], "A text finding");
        assert_eq!(normalized["counts"]["warning"], 1);
    }

    #[test]
    fn a_check_without_counts_counts_its_findings() {
        let raw = json!({
            "findings": [
                { "rule": "a", "severity": "error", "message": "bad" },
                { "rule": "b", "severity": "info", "message": "fyi" }
            ]
        });
        let normalized = normalize_check(&raw, "en");
        assert_eq!(normalized["counts"]["error"], 1);
        assert_eq!(normalized["counts"]["info"], 1);
        assert_eq!(normalized["counts"]["warning"], 0);
        assert_eq!(normalized["findings"][0]["text"], "bad");
    }

    #[test]
    fn unavailable_checks_keep_a_stable_shape() {
        let check = check_unavailable("en");
        assert_eq!(check["available"], false);
        assert_eq!(check["advisory"], true);
        assert_eq!(check["findings"].as_array().unwrap().len(), 0);
        assert_eq!(check["source"], "geokg");
        assert!(check["reason"].as_str().unwrap().contains("GeoKG node"));
    }

    #[test]
    fn the_context_brief_renders_every_section_within_budget() {
        let context = json!({
            "guide": { "name": "Flood guide", "body": "Read the request as hazard × exposure." },
            "methods": [{ "name": "Exposure overlay", "text": "People exposed = population where the hazard reaches." }],
            "cautions": [{ "name": "Modelled grids", "text": "State the model's limits." }],
            "cases": [{ "name": { "en": "Flood case", "zh": "洪水案例" }, "summary": { "en": "Counts exposed people per zone.", "zh": "按分区统计。" } }],
            "related": [{ "name": "Web Mercator", "text": "Never measure area in EPSG:3857." }]
        });
        let brief = context_brief(&context, "en", 4000);
        assert!(brief.contains("Field guide"));
        assert!(brief.contains("Exposure overlay"));
        assert!(brief.contains("Modelled grids"));
        assert!(brief.contains("Flood case"));
        assert!(brief.contains("Web Mercator"));
        let short = context_brief(&context, "en", 120);
        assert!(short.chars().count() <= 120);
        assert!(context_brief(&json!({ "places": [{ "id": "place.1" }] }), "en", 400).is_empty());
    }

    #[test]
    fn the_chinese_brief_uses_the_nodes_chinese_fields() {
        let context = json!({
            "methods": [{ "name": "暴露叠加", "text": "暴露人口等于灾害范围内的人口。" }],
            "cautions": [{ "name": "模型误差", "text": "说明模型局限。" }]
        });
        let brief = context_brief(&context, "zh", 800);
        assert!(brief.contains("暴露叠加"));
        assert!(brief.contains("方法"));
        assert!(brief.contains("模型误差"));
    }

    #[test]
    fn task_fields_are_read_for_context_and_checks() {
        let task = json!({
            "utterance": "How many people were exposed?",
            "goal": { "value": "indicator.population" },
            "area": { "value": { "name": "Wuhan", "iso3": "CHN", "members": [{ "iso3": "CHN" }] } },
            "time": { "value": { "start": "2026-07-01", "end": "2026-07-31" } },
            "outputs": { "value": [
                { "semantic": "population.exposed_count" },
                { "semantic": "cartography.map" },
                { "semantic": "population.exposed_count" }
            ] }
        });
        assert_eq!(
            task_semantics(&task),
            vec![
                "population.exposed_count".to_string(),
                "cartography.map".to_string()
            ]
        );
        assert_eq!(task_countries(&task), vec!["CHN".to_string()]);
        let text = task_text(&task);
        assert!(text.contains("How many people were exposed?"));
        assert!(text.contains("area: Wuhan"));
        assert!(text.contains("2026-07-01..2026-07-31"));
        assert!(text.contains("outputs: population.exposed_count, cartography.map"));
    }
}
