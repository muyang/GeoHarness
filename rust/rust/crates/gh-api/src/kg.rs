//! The knowledge graph the `#/kg` page draws.
//!
//! Two layers meet there in the TypeScript server: this platform's own graph
//! (cards, concepts, case studies) and the GeoKG node's geo-entities, bridged by
//! shared concepts. Only the first layer lives here — the GeoKG node needs a
//! credential this deployment does not have — so the geo layer is reported as
//! unavailable rather than drawn empty and pretended to be complete.
//!
//! Everything below is derived from the catalogue: no separate store, because a
//! graph that can disagree with the cards would be a second truth.

use serde_json::{json, Map, Value};

use crate::store::Shared;

/// The platform's node classes, in the order the page colours them.
const CLASSES: [(&str, &str, &str); 8] = [
    ("CaseStudy", "case study", "案例"),
    ("Publication", "publication", "文献"),
    ("Method", "method", "方法"),
    ("Principle", "principle", "原理"),
    ("Pitfall", "pitfall", "陷阱"),
    ("Operator", "operator", "算子"),
    ("Dataset", "dataset", "数据集"),
    ("Concept", "concept", "概念"),
];

fn relation_labels() -> Vec<Value> {
    [
        ("broader", "broader", "上位"),
        ("related", "related", "相关"),
        ("about", "about", "关于"),
        ("uses", "uses", "使用"),
    ]
    .iter()
    .map(|(id, en, zh)| json!({ "id": id, "label": { "en": en, "zh-CN": zh } }))
    .collect()
}

fn card_class(kind: &str) -> &'static str {
    match kind {
        "data" => "Dataset",
        "operator" | "model" | "skill" => "Operator",
        "workflow" => "Method",
        "knowledge" => "Concept",
        "agent" => "Operator",
        _ => "Concept",
    }
}

/// `GET /api/kg/ontology`: the classes and relations the graph can contain.
pub fn ontology() -> Value {
    json!({
        "classes": CLASSES
            .iter()
            .map(|(id, en, zh)| json!({ "id": id, "label": { "en": en, "zh-CN": zh } }))
            .collect::<Vec<_>>(),
        "relations": relation_labels(),
    })
}

fn concepts_of(store: &Shared) -> Vec<Value> {
    store
        .lock()
        .extra
        .get("concepts")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn cards_of(store: &Shared) -> Vec<Value> {
    let state = store.lock();
    state
        .cards
        .iter()
        .chain(state.user_cards.iter())
        .cloned()
        .collect()
}

fn label_of(value: &Value) -> Value {
    value
        .get("label")
        .cloned()
        .or_else(|| value.get("discoverable").and_then(|d| d.get("name")).cloned())
        .unwrap_or_else(|| json!({ "en": value.get("id").cloned().unwrap_or_default() }))
}

/// `GET /api/kg/graph`: nodes and edges, optionally narrowed by a search term.
pub fn graph(store: &Shared, query: Option<&str>) -> Value {
    let needle = query.unwrap_or("").trim().to_lowercase();
    let concepts = concepts_of(store);
    let cards = cards_of(store);

    let matches = |id: &str, label: &Value| {
        if needle.is_empty() {
            return true;
        }
        if id.to_lowercase().contains(&needle) {
            return true;
        }
        label
            .as_object()
            .map(|m| {
                m.values()
                    .filter_map(Value::as_str)
                    .any(|text| text.to_lowercase().contains(&needle))
            })
            .unwrap_or(false)
    };

    let mut nodes: Vec<Value> = Vec::new();
    let mut edges: Vec<Value> = Vec::new();
    let mut present: std::collections::HashSet<String> = std::collections::HashSet::new();

    for concept in &concepts {
        let Some(id) = concept.get("id").and_then(Value::as_str) else { continue };
        let label = label_of(concept);
        if !matches(id, &label) {
            continue;
        }
        present.insert(id.to_string());
        nodes.push(json!({
            "id": id,
            "layer": "platform",
            "cls": "Concept",
            "label": label,
            "props": {
                "broader": concept.get("broader").cloned().unwrap_or(json!([])),
                "related": concept.get("related").cloned().unwrap_or(json!([])),
                "alignment": concept.get("alignment").cloned().unwrap_or(Value::Null),
            },
        }));
    }

    for card in &cards {
        let Some(id) = card.get("id").and_then(Value::as_str) else { continue };
        let label = label_of(card);
        if !matches(id, &label) {
            continue;
        }
        present.insert(id.to_string());
        let kind = card.get("type").and_then(Value::as_str).unwrap_or("data");
        nodes.push(json!({
            "id": id,
            "layer": "platform",
            "cls": card_class(kind),
            "label": label,
            "props": {
                "type": kind,
                "source": card.get("source").cloned().unwrap_or(Value::Null),
                "status": card.get("status").cloned().unwrap_or(Value::Null),
                "provider": card.get("discoverable").and_then(|d| d.get("provider")).cloned().unwrap_or(Value::Null),
            },
        }));
    }

    // Relations only between nodes that are actually in the result.
    for concept in &concepts {
        let Some(id) = concept.get("id").and_then(Value::as_str) else { continue };
        if !present.contains(id) {
            continue;
        }
        for (key, predicate) in [("broader", "broader"), ("related", "related")] {
            for target in concept
                .get(key)
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                if present.contains(target) {
                    edges.push(json!({ "s": id, "p": predicate, "o": target }));
                }
            }
        }
    }
    for card in &cards {
        let Some(id) = card.get("id").and_then(Value::as_str) else { continue };
        if !present.contains(id) {
            continue;
        }
        for concept in card
            .get("discoverable")
            .and_then(|d| d.get("concepts"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            if present.contains(concept) {
                edges.push(json!({ "s": id, "p": "about", "o": concept }));
            }
        }
    }

    json!({ "nodes": nodes, "edges": edges })
}

/// `GET /api/kg/node/{id}`: one node and its immediate neighbourhood.
pub fn node_detail(store: &Shared, id: &str) -> Option<Value> {
    let full = graph(store, None);
    let nodes = full.get("nodes").and_then(Value::as_array).cloned().unwrap_or_default();
    let edges = full.get("edges").and_then(Value::as_array).cloned().unwrap_or_default();
    let node = nodes
        .iter()
        .find(|n| n.get("id").and_then(Value::as_str) == Some(id))?
        .clone();
    let touching: Vec<Value> = edges
        .iter()
        .filter(|e| {
            e.get("s").and_then(Value::as_str) == Some(id)
                || e.get("o").and_then(Value::as_str) == Some(id)
        })
        .cloned()
        .collect();
    let neighbour_ids: std::collections::HashSet<&str> = touching
        .iter()
        .flat_map(|e| {
            [
                e.get("s").and_then(Value::as_str).unwrap_or_default(),
                e.get("o").and_then(Value::as_str).unwrap_or_default(),
            ]
        })
        .filter(|other| *other != id)
        .collect();
    let neighbours: Vec<Value> = nodes
        .iter()
        .filter(|n| {
            n.get("id")
                .and_then(Value::as_str)
                .map(|nid| neighbour_ids.contains(nid))
                .unwrap_or(false)
        })
        .cloned()
        .collect();
    Some(json!({
        "node": node,
        "nodes": neighbours,
        "edges": touching,
        // The geo layer needs the GeoKG node; without it there is nothing honest
        // to put here, and an empty list says exactly that.
        "geo": [],
    }))
}

/// `GET /api/kg/layers`: what each layer holds, and whether it can be drawn.
pub fn layers(store: &Shared, geo: Option<Value>) -> Value {
    let graph_all = graph(store, None);
    let nodes = graph_all.get("nodes").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut classes: Map<String, Value> = Map::new();
    for (id, _, _) in CLASSES {
        classes.insert(id.to_string(), json!(0));
    }
    for node in &nodes {
        if let Some(cls) = node.get("cls").and_then(Value::as_str) {
            let count = classes.get(cls).and_then(Value::as_u64).unwrap_or(0);
            classes.insert(cls.to_string(), json!(count + 1));
        }
    }
    let cards = nodes
        .iter()
        .filter(|n| n.get("cls").and_then(Value::as_str) != Some("Concept"))
        .count();
    let edges = graph_all.get("edges").and_then(Value::as_array).map(Vec::len).unwrap_or(0);
    json!({
        "platform": {
            "nodes": nodes.len(),
            "cards": cards,
            "edges": edges,
            "classes": classes,
        },
        "geo": match &geo {
            Some(stats) => json!({ "status": "ok", "stats": stats }),
            None => json!({
                "status": "unavailable",
                "reason": "the GeoKG node is not reachable or has no credential configured",
                "stats": Value::Null,
            }),
        },
        "bridges": { "cross": 0, "entities": 0 },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> Shared {
        std::sync::Arc::new(crate::store::SharedState::new(
            gh_store::State::fresh(),
            std::path::PathBuf::from("/tmp/nonexistent-kg-test.json"),
        ))
    }

    #[test]
    fn the_graph_holds_cards_and_concepts_with_edges_between_them() {
        let g = graph(&store(), None);
        let nodes = g["nodes"].as_array().unwrap();
        let edges = g["edges"].as_array().unwrap();
        assert!(nodes.len() > 80, "nodes: {}", nodes.len());
        assert!(edges.iter().any(|e| e["p"] == "about"), "a card must link to its concept");
        assert!(edges.iter().any(|e| e["p"] == "broader"), "concepts link upward");
    }

    #[test]
    fn a_search_narrows_both_nodes_and_edges() {
        let all = graph(&store(), None);
        let flood = graph(&store(), Some("flood"));
        assert!(flood["nodes"].as_array().unwrap().len() < all["nodes"].as_array().unwrap().len());
        for edge in flood["edges"].as_array().unwrap() {
            let ids: Vec<&str> = flood["nodes"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|n| n["id"].as_str())
                .collect();
            assert!(ids.contains(&edge["s"].as_str().unwrap()));
            assert!(ids.contains(&edge["o"].as_str().unwrap()));
        }
    }

    #[test]
    fn the_ontology_names_the_classes_the_graph_uses() {
        let o = ontology();
        let ids: Vec<&str> = o["classes"].as_array().unwrap().iter().filter_map(|c| c["id"].as_str()).collect();
        assert!(ids.contains(&"Dataset") && ids.contains(&"Concept"));
        assert!(!o["relations"].as_array().unwrap().is_empty());
    }

    #[test]
    fn an_unknown_node_is_not_invented() {
        assert!(node_detail(&store(), "gc:data/nope").is_none());
        let detail = node_detail(&store(), "flood.extent").expect("a seeded concept");
        assert_eq!(detail["node"]["cls"], "Concept");
        assert!(!detail["edges"].as_array().unwrap().is_empty());
    }
}