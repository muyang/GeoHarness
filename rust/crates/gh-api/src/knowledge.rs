//! `/api/goals`, `/api/kg` and card detail enrichment.
//!
//! The goal list has two halves, and the split matters:
//!
//! * **static templates** (`GOALS` in `server/planner/taskparse.ts`) are prose —
//!   labels, acceptance checks — so they are dumped to JSON with the seed rather
//!   than re-typed;
//! * **open goals** are derived: any quantity a runnable data card produces is
//!   askable, and that set must follow the catalogue. So it is computed here, not
//!   dumped, and adding a data card changes it automatically.

use serde_json::{json, Value};

use crate::store::Shared;

/// Goal ids whose root makes them a container rather than a quantity.
const NOT_GOAL_PREFIXES: [&str; 13] = [
    "area.", "admin.", "zone.", "study.", "cartography.", "report.", "stats.", "crs.", "network.",
    "geometry.", "imagery.", "analysis.", "ninocrop.",
];

/// Words that say how a quantity is measured, not what it is.
const MEASURE_WORDS: [&str; 22] = [
    "density", "densities", "count", "counts", "number", "share", "rate", "ratio", "index",
    "total", "amount", "level", "value", "values", "data", "per km2", "密度", "数量", "个数",
    "占比", "比例", "比率",
];

fn not_goal(semantic: &str) -> bool {
    NOT_GOAL_PREFIXES.iter().any(|p| semantic.starts_with(p)) || semantic.starts_with("enso.")
}

fn cap(text: &str) -> String {
    let mut chars = text.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
        None => String::new(),
    }
}

/// The static templates, as the API's `goalChoices()` shows them.
///
/// Read from the embedded seed rather than the state file: these are code
/// constants (prose labels and acceptance checks), and a store written before
/// they existed must still serve them.
fn static_goals() -> Vec<Value> {
    gh_store::seed::seed().goals.clone()
}

/// `openGoals()`: one goal per quantity the catalogue can actually produce.
pub fn open_goals(store: &Shared) -> Vec<Value> {
    let state = store.state.lock().expect("store lock");
    let concepts = state
        .extra
        .get("concepts")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let cards: Vec<Value> = state
        .cards
        .iter()
        .chain(state.user_cards.iter())
        .cloned()
        .collect();
    drop(state);

    // semantic -> (shape, temporal, terms)
    let mut by: Vec<(String, String, bool, Vec<String>)> = Vec::new();
    for card in &cards {
        if card.get("type").and_then(Value::as_str) != Some("data") {
            continue;
        }
        let status = card.get("status").and_then(Value::as_str).unwrap_or("");
        let source = card.get("source").and_then(Value::as_str).unwrap_or("");
        if !(status == "public" || source == "local") {
            continue;
        }
        let Some(inv) = card.get("invocable") else {
            continue;
        };
        let protocol = inv
            .get("binding")
            .and_then(|b| b.get("protocol"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let inputs = inv.get("inputs").and_then(Value::as_array).map(Vec::len).unwrap_or(0);
        if protocol == "catalog" || inputs > 0 {
            continue;
        }
        let Some(out) = inv.get("outputs").and_then(Value::as_array).and_then(|o| o.first()) else {
            continue;
        };
        let Some(semantic) = out.get("semantic").and_then(Value::as_str) else {
            continue;
        };
        if semantic == "*" || not_goal(semantic) {
            continue;
        }
        let kind = out.get("kind").and_then(Value::as_str).unwrap_or("");
        let geometry = out.get("geometry").and_then(Value::as_str).unwrap_or("");
        let keywords: String = card
            .get("discoverable")
            .and_then(|d| d.get("keywords"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" ");
        let id = card.get("id").and_then(Value::as_str).unwrap_or("");
        let country = kind == "vector"
            && geometry == "polygon"
            && (format!("{id} {keywords}").to_lowercase().contains("country")
                || keywords.contains("wb-")
                || keywords.contains("fao-")
                || id.contains("wb-")
                || id.contains("fao-"));
        let shape = if kind == "raster" {
            "grid"
        } else if geometry == "point" {
            "points"
        } else if country {
            "country"
        } else {
            "zones"
        };
        let temporal = out.get("temporal").map(|t| !t.is_null()).unwrap_or(false);

        let labels: Vec<String> = concepts
            .iter()
            .find(|c| c.get("id").and_then(Value::as_str) == Some(semantic))
            .and_then(|c| c.get("label"))
            .and_then(Value::as_object)
            .map(|m| m.values().filter_map(Value::as_str).map(str::to_string).collect())
            .unwrap_or_default();
        let terms: Vec<String> = labels
            .into_iter()
            .chain(
                card.get("discoverable")
                    .and_then(|d| d.get("keywords"))
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(str::to_string),
            )
            .filter(|t| t.chars().count() >= 2)
            .map(|t| strip_parenthetical(&t.to_lowercase()))
            .filter(|t| !t.is_empty())
            .collect();

        let existing = by.iter().position(|(s, ..)| s == semantic);
        match existing {
            Some(index) => {
                let entry = &mut by[index];
                for term in terms {
                    if !entry.3.contains(&term) {
                        entry.3.push(term);
                    }
                }
                if shape == "country" {
                    entry.1 = "country".into();
                }
            }
            None => by.push((semantic.to_string(), shape.to_string(), temporal, terms)),
        }
    }

    // A term several quantities share names none of them; a bare measure word says how, not what.
    let mut df: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for (_, _, _, terms) in &by {
        for term in terms {
            *df.entry(term.clone()).or_default() += 1;
        }
    }
    by.iter_mut().for_each(|entry| {
        entry
            .3
            .retain(|t| df.get(t).copied().unwrap_or(0) < 3 && !MEASURE_WORDS.contains(&t.as_str()));
    });

    by.into_iter()
        .map(|(semantic, shape, _temporal, terms)| {
            let label = concepts
                .iter()
                .find(|c| c.get("id").and_then(Value::as_str) == Some(semantic.as_str()))
                .and_then(|c| c.get("label"))
                .cloned()
                .unwrap_or_else(|| json!({ "en": semantic }));
            let en = label.get("en").and_then(Value::as_str).unwrap_or(&semantic).to_string();
            let zh = label
                .get("zh-CN")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| en.clone());
            let (text_en, text_zh) = if shape == "country" {
                (format!("{} by country", cap(&en)), format!("各国{zh}"))
            } else {
                (format!("{} by area", cap(&en)), format!("分区{zh}"))
            };
            json!({
                "id": format!("kg:{semantic}"),
                "label": { "en": text_en, "zh-CN": text_zh },
                "indicator": true,
                "composite": false,
                "open": true,
                "shape": shape,
                "terms": terms,
            })
        })
        .collect()
}

fn strip_parenthetical(text: &str) -> String {
    // "road density (km/km²)" -> "road density"
    let mut out = String::new();
    let mut depth: usize = 0;
    for ch in text.chars() {
        match ch {
            '(' | '（' => depth += 1,
            ')' | '）' => depth = depth.saturating_sub(1),
            _ if depth == 0 => out.push(ch),
            _ => {}
        }
    }
    out.trim().to_string()
}

/// `GET /api/goals`.
pub fn goal_choices(store: &Shared) -> Vec<Value> {
    let statics = static_goals();
    let covered: Vec<String> = statics
        .iter()
        .filter_map(|g| g.get("semantic").and_then(Value::as_str).map(str::to_string))
        .collect();
    let mut out: Vec<Value> = statics
        .iter()
        .map(|g| {
            json!({
                "id": g.get("id"),
                "label": g.get("label"),
                "indicator": g.get("indicator").and_then(Value::as_bool).unwrap_or(false),
                "composite": g.get("composite").and_then(Value::as_bool).unwrap_or(false),
            })
        })
        .collect();
    for goal in open_goals(store) {
        let semantic = goal
            .get("id")
            .and_then(Value::as_str)
            .and_then(|id| id.strip_prefix("kg:"))
            .unwrap_or("")
            .to_string();
        if covered.contains(&semantic) {
            continue;
        }
        out.push(goal);
    }
    out
}

/// `GET /api/kg`: the concept registry the search draws on.
pub fn concepts(store: &Shared) -> Value {
    let state = store.state.lock().expect("store lock");
    json!({ "concepts": state.extra.get("concepts").cloned().unwrap_or_else(|| json!([])) })
}

/// `GET /api/runs/summary`: counters for the project header.
pub fn runs_summary(store: &Shared, user: &gh_core::User, project_id: &str) -> Value {
    let state = store.state.lock().expect("store lock");
    let runs = state
        .extra
        .get("runs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let in_project: Vec<&Value> = runs
        .iter()
        .filter(|r| r.get("projectId").and_then(Value::as_str) == Some(project_id))
        .collect();
    let succeeded = |r: &&Value| r.get("status").and_then(Value::as_str) == Some("succeeded");
    json!({
        "total": in_project.len(),
        "toAccept": in_project.iter().filter(|r| succeeded(r)).count(),
        "mine": in_project
            .iter()
            .filter(|r| succeeded(r) && r.get("userId").and_then(Value::as_str) == Some(user.id.as_str()))
            .count(),
    })
}

/// `GET /api/cards/:id`: the card plus what the detail panel shows about it.
pub fn card_detail(store: &Shared, user: Option<&gh_core::User>, card: &Value) -> Value {
    let mut detail = card.clone();
    let level = crate::cards::description_level(card.as_object().expect("cards are objects"));
    let id = card.get("id").and_then(Value::as_str).unwrap_or("");
    let (owner, reviews, used_by) = {
        let state = store.state.lock().expect("store lock");
        let owner = state
            .ownership
            .get(id)
            .and_then(|o| state.user_by_id(&o.user_id))
            .map(|u| u.name.clone());
        let reviews: Vec<Value> = state
            .extra
            .get("reviews")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|r| r.get("cardId").and_then(Value::as_str) == Some(id))
            .map(|r| {
                let mut review = r.clone();
                let by_name = r
                    .get("by")
                    .and_then(Value::as_str)
                    .and_then(|by| state.user_by_id(by))
                    .map(|u| u.name.clone());
                review["byName"] = json!(by_name);
                review
            })
            .collect();
        let used_by = state
            .extra
            .get("plans")
            .and_then(Value::as_array)
            .map(|plans| {
                plans
                    .iter()
                    .filter(|p| {
                        p.get("steps")
                            .and_then(Value::as_array)
                            .map(|steps| {
                                steps.iter().any(|s| {
                                    s.get("cardId").and_then(Value::as_str) == Some(id)
                                })
                            })
                            .unwrap_or(false)
                    })
                    .count()
            })
            .unwrap_or(0);
        (owner, reviews, used_by)
    };
    let object = detail.as_object_mut().expect("cards are objects");
    object.insert("level".into(), json!(level));
    // Live state comes from the federated nodes; none are registered yet.
    object.insert("live".into(), Value::Null);
    object.insert("usedBy".into(), json!(used_by));
    object.insert("reviews".into(), Value::Array(reviews));
    object.insert("owner".into(), json!(owner));
    let _ = user;
    detail
}