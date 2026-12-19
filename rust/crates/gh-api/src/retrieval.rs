//! Card retrieval: `server/retrieval.ts`, minus the knowledge graph.
//!
//! Scoring is keyword + concept expansion. The TypeScript version additionally
//! asks GeoKG for related nodes; that store is not ported, so a card found only
//! through the graph will not appear here. The keyword and concept paths are
//! faithful, which is what the search box and the filters use.

use serde_json::{json, Value};

use crate::cards::description_level;
use crate::store::Shared;

const STOPWORDS: [&str; 14] = [
    "the", "of", "in", "and", "for", "to", "by", "with", "what", "how", "many", "are", "is", "show",
];

/// Latin words of 2+ chars plus 2-character CJK shingles, deduplicated.
pub fn tokenize(query: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let lower = query.to_lowercase();

    let mut word = String::new();
    for ch in lower.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' {
            word.push(ch);
        } else {
            flush_word(&mut word, &mut out);
        }
    }
    flush_word(&mut word, &mut out);

    // CJK: two-character shingles so "洪水暴露人口" matches "洪水" and "人口".
    for run in lower.split(|c: char| !is_cjk(c)) {
        let chars: Vec<char> = run.chars().collect();
        if chars.len() < 2 {
            if chars.len() == 1 && is_cjk(chars[0]) {
                out.push(chars[0].to_string());
            }
            continue;
        }
        for pair in chars.windows(2) {
            out.push(pair.iter().collect());
        }
    }

    let mut seen = std::collections::HashSet::new();
    out.retain(|t| seen.insert(t.clone()));
    out
}

fn flush_word(word: &mut String, out: &mut Vec<String>) {
    if word.len() >= 2 && !STOPWORDS.contains(&word.as_str()) {
        out.push(word.clone());
    }
    word.clear();
}

fn is_cjk(c: char) -> bool {
    matches!(c, '\u{4e00}'..='\u{9fff}')
}

/// `dataTheme()`: the theme a data card belongs to, by topic or concept root.
fn data_theme(card: &Value) -> Option<String> {
    const THEMES: [&str; 8] = [
        "geospatial",
        "climate",
        "land",
        "water",
        "population",
        "infrastructure",
        "health",
        "economy",
    ];
    if card.get("type").and_then(Value::as_str) != Some("data") {
        return None;
    }
    let topics: Vec<&str> = card
        .get("discoverable")
        .and_then(|d| d.get("topics"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    if let Some(theme) = THEMES.iter().find(|t| topics.contains(t)) {
        return Some((*theme).to_string());
    }
    let root = card
        .get("invocable")
        .and_then(|i| i.get("outputs"))
        .and_then(Value::as_array)
        .and_then(|o| o.first())
        .and_then(|p| p.get("semantic"))
        .and_then(Value::as_str)
        .or_else(|| {
            card.get("discoverable")
                .and_then(|d| d.get("concepts"))
                .and_then(Value::as_array)
                .and_then(|c| c.first())
                .and_then(Value::as_str)
        })
        .unwrap_or("");
    let root = root.split('.').next().unwrap_or("");
    let mapped = match root {
        "climate" | "weather" => "climate",
        "land" | "landcover" => "land",
        "water" | "flood" => "water",
        "population" | "settlement" => "population",
        "transport" | "network" | "facility" => "infrastructure",
        "health" | "accessibility" => "health",
        "economy" => "economy",
        _ => "geospatial",
    };
    Some(mapped.to_string())
}

struct Query<'a> {
    q: Option<&'a str>,
    kind: Option<&'a str>,
    source: Option<&'a str>,
    min_level: Option<u8>,
    theme: Option<&'a str>,
}

/// Is this card visible to the caller? Mirrors `canSee()` for the cases the port
/// models: workspace-owned cards are private to their owner, public cards are
/// open, local cards belong to their owner or project members.
pub(crate) fn can_see(store: &Shared, card: &Value, user: Option<&gh_core::User>) -> bool {
    // A guest node's cards belong to the project that admitted it, and to nobody
    // else: they are not part of the platform's own catalogue.
    if let Some(project_id) = card.pointer("/extensions/guest/project").and_then(Value::as_str) {
        let expired = card
            .pointer("/extensions/guest/until")
            .and_then(Value::as_str)
            .and_then(|until| chrono::DateTime::parse_from_rfc3339(until).ok())
            .map(|until| until.timestamp_millis() <= chrono::Utc::now().timestamp_millis())
            .unwrap_or(true);
        if expired {
            return false;
        }
        let Some(user) = user else { return false };
        let state = store.lock();
        return state
            .projects
            .iter()
            .find(|p| p.id == project_id)
            .map(|p| p.members.iter().any(|m| m.user_id == user.id))
            .unwrap_or(false);
    }
    let workspace_owner = card
        .get("extensions")
        .and_then(|e| e.get("workspace"))
        .and_then(|w| w.get("owner"))
        .and_then(Value::as_str);
    if let Some(owner) = workspace_owner {
        let Some(user) = user else { return false };
        if user.id == owner {
            return true;
        }
        // A lent computer lends its files to the project, not to every account.
        let workspace_id = card
            .get("extensions")
            .and_then(|e| e.get("workspace"))
            .and_then(|w| w.get("id"))
            .and_then(Value::as_str)
            .unwrap_or("");
        return crate::workspaces::may_use(store, workspace_id, user);
    }
    let source = card.get("source").and_then(Value::as_str).unwrap_or("");
    let status = card.get("status").and_then(Value::as_str).unwrap_or("");
    if source != "local" || status == "public" {
        return true;
    }
    let Some(user) = user else {
        return false;
    };
    let state = store.lock();
    let id = card.get("id").and_then(Value::as_str).unwrap_or("");
    if let Some(owner) = state.ownership.get(id) {
        if owner.user_id == user.id {
            return true;
        }
        if state
            .projects
            .iter()
            .find(|p| p.id == owner.project_id)
            .map(|p| p.members.iter().any(|m| m.user_id == user.id))
            .unwrap_or(false)
        {
            return true;
        }
    }
    status == "review" && matches!(user.role, gh_core::Role::Reviewer | gh_core::Role::Admin)
}

/// `searchCards()`: filter, score, sort. Returns `(results, concept_hits, related)`.
pub fn search_cards(
    store: &Shared,
    query: &Value,
    user: Option<&gh_core::User>,
) -> (Vec<Value>, Vec<String>, Vec<String>) {
    let q = query.get("q").and_then(Value::as_str).filter(|s| !s.is_empty());
    let parsed = Query {
        q,
        kind: query
            .get("type")
            .and_then(Value::as_str)
            .filter(|t| *t != "all"),
        source: query
            .get("source")
            .and_then(Value::as_str)
            .filter(|s| *s != "all" && !s.is_empty()),
        min_level: query
            .get("level")
            .and_then(Value::as_u64)
            .filter(|l| *l > 0)
            .map(|l| l as u8),
        theme: query
            .get("theme")
            .and_then(Value::as_str)
            .filter(|t| *t != "all"),
    };
    let mut terms = parsed.q.map(tokenize).unwrap_or_default();

    // Alias expansion: a node's word for a concept ("water.river") and this
    // catalogue's word ("water.surface") must find the same cards. The alias
    // table is curated, so this adds synonyms — never an equivalence claim.
    {
        let mut extra: Vec<String> = Vec::new();
        for term in terms.clone() {
            let canonical = crate::aliases::canonical(&term).unwrap_or(term.as_str()).to_string();
            for name in crate::aliases::names_of(&canonical) {
                if !terms.contains(&name) {
                    extra.push(name);
                }
            }
        }
        terms.extend(extra);
    }

    // Concept expansion: a query term matched against concept labels pulls in its
    // relatives (recall only — never an equivalence claim).
    let (concept_hits, related_hits) = {
        let state = store.lock();
        let concepts = state
            .extra
            .get("concepts")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        drop(state);
        let mut hits: Vec<String> = Vec::new();
        let mut related: Vec<String> = Vec::new();
        if !terms.is_empty() {
            for concept in &concepts {
                let labels: Vec<String> = concept
                    .get("label")
                    .and_then(Value::as_object)
                    .map(|m| {
                        m.values()
                            .filter_map(Value::as_str)
                            .map(|s| s.to_lowercase())
                            .collect()
                    })
                    .unwrap_or_default();
                let matched = terms.iter().any(|t| {
                    labels.iter().any(|label| {
                        label.contains(t.as_str()) || (t.chars().count() > 3 && t.contains(label.as_str()))
                    })
                });
                if !matched {
                    continue;
                }
                if let Some(id) = concept.get("id").and_then(Value::as_str) {
                    hits.push(id.to_string());
                }
                for rel in concept
                    .get("related")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                {
                    related.push(rel.to_string());
                }
            }
        }
        (hits, related)
    };

    let cards = {
        let state = store.lock();
        state
            .cards
            .iter()
            .chain(state.user_cards.iter())
            .cloned()
            .collect::<Vec<_>>()
    };

    let mut scored: Vec<(Value, i64)> = Vec::new();
    for card in cards {
        if !can_see(store, &card, user) {
            continue;
        }
        if let Some(kind) = parsed.kind {
            if card.get("type").and_then(Value::as_str) != Some(kind) {
                continue;
            }
        }
        if let Some(source) = parsed.source {
            if card.get("source").and_then(Value::as_str) != Some(source) {
                continue;
            }
        }
        let level = description_level(card.as_object().expect("cards are objects"));
        if let Some(min) = parsed.min_level {
            if level < min {
                continue;
            }
        }
        if let Some(theme) = parsed.theme {
            if data_theme(&card).as_deref() != Some(theme) {
                continue;
            }
        }
        let status = card.get("status").and_then(Value::as_str).unwrap_or("");
        let source = card.get("source").and_then(Value::as_str).unwrap_or("");
        if status == "draft" && source != "local" {
            continue;
        }

        let mut score = if terms.is_empty() { 1 } else { 0 };
        let mut via: Vec<String> = Vec::new();
        if !terms.is_empty() {
            let mut hay = String::new();
            if let Some(d) = card.get("discoverable") {
                for key in ["name", "summary"] {
                    if let Some(map) = d.get(key).and_then(Value::as_object) {
                        for value in map.values().filter_map(Value::as_str) {
                            hay.push_str(value);
                            hay.push(' ');
                        }
                    }
                }
                for key in ["keywords", "topics"] {
                    for value in d.get(key).and_then(Value::as_array).into_iter().flatten() {
                        if let Some(text) = value.as_str() {
                            hay.push_str(text);
                            hay.push(' ');
                        }
                    }
                }
            }
            hay.push_str(card.get("id").and_then(Value::as_str).unwrap_or(""));
            let hay = hay.to_lowercase();
            for term in &terms {
                if hay.contains(term.as_str()) {
                    score += 2;
                }
            }
            let mut card_concepts: Vec<String> = card
                .get("discoverable")
                .and_then(|d| d.get("concepts"))
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect();
            if let Some(output) = card
                .get("composable")
                .and_then(|c| c.get("outputSemantics"))
                .and_then(Value::as_str)
            {
                card_concepts.push(output.to_string());
            }
            for concept in card_concepts {
                if concept_hits.contains(&concept) {
                    score += 3;
                    via.push(concept);
                } else if related_hits.contains(&concept) {
                    score += 1;
                    via.push(format!("~{concept}"));
                }
            }
        }
        if score == 0 {
            continue;
        }
        let mut result = card.clone();
        let object = result.as_object_mut().expect("cards are objects");
        object.insert("level".into(), json!(level));
        object.insert("via".into(), json!(via));
        object.insert(
            "mine".into(),
            json!(user
                .map(|u| {
                    store
                        .state
                        .lock()
                        .expect("store lock")
                        .ownership
                        .get(card.get("id").and_then(Value::as_str).unwrap_or(""))
                        .map(|o| o.user_id == u.id)
                        .unwrap_or(false)
                })
                .unwrap_or(false)),
        );
        scored.push((result, score));
    }

    scored.sort_by(|a, b| {
        let platform = |card: &Value| {
            card.get("evaluation")
                .and_then(|e| e.get("platformScore"))
                .and_then(Value::as_f64)
                .unwrap_or(0.0)
        };
        b.1.cmp(&a.1)
            .then_with(|| platform(&b.0).partial_cmp(&platform(&a.0)).unwrap_or(std::cmp::Ordering::Equal))
    });
    let results = scored.into_iter().map(|(card, _)| card).collect();

    let related: Vec<String> = related_hits
        .iter()
        .filter(|r| !concept_hits.contains(r))
        .cloned()
        .collect();
    (results, concept_hits, related)
}

/// `listView()`: the fields a tile needs, so the list response stays small.
pub fn list_view(card: &Value) -> Value {
    let discoverable = card.get("discoverable").cloned().unwrap_or(Value::Null);
    let pick = |key: &str| discoverable.get(key).cloned().unwrap_or(Value::Null);
    let invocable = card.get("invocable").map(|inv| {
        let port = |p: &Value| {
            json!({
                "name": p.get("name"),
                "kind": p.get("kind"),
                "semantic": p.get("semantic"),
            })
        };
        json!({
            "binding": { "protocol": inv.get("binding").and_then(|b| b.get("protocol")) },
            "auth": inv.get("auth"),
            "inputs": inv.get("inputs").and_then(Value::as_array).map(|list| list.iter().map(port).collect::<Vec<_>>()).unwrap_or_default(),
            "outputs": inv.get("outputs").and_then(Value::as_array).map(|list| list.iter().map(port).collect::<Vec<_>>()).unwrap_or_default(),
        })
    });
    json!({
        "id": card.get("id"),
        "version": card.get("version"),
        "type": card.get("type"),
        "source": card.get("source"),
        "status": card.get("status"),
        "level": card.get("level"),
        "via": card.get("via"),
        "mine": card.get("mine"),
        "theme": data_theme(card),
        "discoverable": {
            "name": pick("name"),
            "summary": pick("summary"),
            "concepts": pick("concepts"),
            "topics": pick("topics"),
            "coverage": pick("coverage"),
            "provider": pick("provider"),
        },
        "evaluation": {
            "runs": card.get("evaluation").and_then(|e| e.get("runs")).cloned().unwrap_or(json!(0)),
            "platformScore": card.get("evaluation").and_then(|e| e.get("platformScore")).cloned().unwrap_or(Value::Null),
        },
        "invocable": invocable,
        "case": card.get("extensions").and_then(|e| e.get("case")).is_some().then_some(true),
    })
}